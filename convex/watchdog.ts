// Deadline monitoring. Two independent mechanisms watch every open call:
//   1. timers scheduled in the same transaction that created the call (exactly-once, fire at the deadline), and
//   2. a periodic sweep (cron) that re-checks every open call, in case a timer was lost or limits changed.
// Both run the same idempotent check, so firing twice is harmless and firing never depends on a person watching a screen.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { addEvent } from "./calls";
import { audit, guard } from "./lib/access";
import { dueAlarms, type CallStatus } from "./lib/fsm";
import { AUDIT_SEAL_BATCH, DEADLINE, DESK_TIMEOUT, MAX_ALARMS_PER_CALL, MAX_OPEN_CALLS, MAX_RESPONDERS_PER_CALL, MESSAGE_RETENTION, SESSION_IDLE, UNIT_SILENT_AFTER } from "./lib/limits";
import { bumpDay } from "./lib/rollup";

const ALARM_TEXT: Record<string, string> = {
  unassigned: 'NO UNIT ASSIGNED', not_enroute: 'NO UNIT EN ROUTE', not_on_scene: 'NO UNIT ON SCENE', unit_silent: 'UNIT SILENT - CHECK ON CREW',
};

async function checkCall(ctx: MutationCtx, call: Doc<"calls">, now: number) {
  if (!call.open) return;
  const rows = await ctx.db.query("call_responders").withIndex("by_call", (q) => q.eq("call_id", call._id)).take(MAX_RESPONDERS_PER_CALL);
  const active = rows.filter((r) => r.status !== 'cleared');
  const due: string[] = dueAlarms({ status: call.status as CallStatus, priority: call.priority, created_at: call.created_at, enroute_at: call.enroute_at, on_scene_at: call.on_scene_at, activeUnits: active.length }, now, DEADLINE);
  if (active.some((r) => now - r.changed_at >= UNIT_SILENT_AFTER && (r.status === 'enroute' || r.status === 'on_scene' || r.status === 'transporting'))) due.push('unit_silent');
  // An alarm is raised once per kind while it stands; unit_silent re-arms after it has been cleared by a status change.
  const standing = new Set(call.alarms.filter((a) => !a.cleared_at).map((a) => a.kind));
  const everRaised = new Set(call.alarms.map((a) => a.kind));
  const raise = due.filter((k) => !standing.has(k) && (k === 'unit_silent' || !everRaised.has(k)));
  if (!raise.length || call.alarms.length + raise.length > MAX_ALARMS_PER_CALL) return;
  await ctx.db.patch(call._id, { alarms: [...call.alarms, ...raise.map((kind) => ({ kind, at: now }))] });
  await bumpDay(ctx, call.day, (d) => ({ alarms: d.alarms + raise.length }));
  for (const kind of raise) {
    await addEvent(ctx, call, null, 'alarm', `ALARM: ${ALARM_TEXT[kind]}`);
    await ctx.scheduler.runAfter(0, internal.pushNode.deliver, {
      audience: kind === 'unit_silent' ? 'desk' : 'escalation', call_id: call._id, attempt: 1,
      alert: { title: `${ALARM_TEXT[kind]} - P${call.priority} ${call.nature}`, body: `Call #${call.call_number} needs attention now.`, url: `/calls/${call._id}`, tag: `alarm-${call._id}-${kind}`, urgent: true },
    });
  }
}

export const check = internalMutation({
  args: { call_id: v.id("calls") },
  handler: async (ctx, a) => {
    const call = await ctx.db.get(a.call_id);
    if (call) await checkCall(ctx, call, Date.now());
  },
});

export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const open = await ctx.db.query("calls").withIndex("by_open", (q) => q.eq("open", true)).take(MAX_OPEN_CALLS);
    for (const c of open) await checkCall(ctx, c, now);
    // Desk watchdog: open calls with nobody on the dispatch desk is itself an alarm.
    const desk = await ctx.db.query("dispatch_desk").take(20);
    const attended = desk.some((d) => d.heartbeat_at > now - DESK_TIMEOUT);
    for (const d of desk) if (d.heartbeat_at <= now - DESK_TIMEOUT) await ctx.db.delete(d._id);
    const standing = (await ctx.db.query("system_alarms").withIndex("by_kind", (q) => q.eq("kind", 'desk_unattended')).order("desc").take(1))[0];
    const active = standing && !standing.cleared_at;
    if (open.length && !attended && !active) {
      await ctx.db.insert("system_alarms", { kind: 'desk_unattended', at: now, detail: `${open.length} open call${open.length > 1 ? 's' : ''} and no dispatcher on the desk` });
      await ctx.scheduler.runAfter(0, internal.pushNode.deliver, {
        audience: 'desk', attempt: 1,
        alert: { title: 'DISPATCH DESK UNATTENDED', body: `${open.length} open call${open.length > 1 ? 's' : ''} and no dispatcher signed on.`, url: '/', tag: 'desk-unattended', urgent: true },
      });
    } else if (active && (attended || !open.length)) await ctx.db.patch(standing._id, { cleared_at: now });
  },
});

/** Dispatcher signs on / off the desk; while signed on the client sends a heartbeat every 20 s. */
export const desk = mutation({
  args: { token: v.string(), on: v.boolean(), heartbeat: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher'] });
    const row = await ctx.db.query("dispatch_desk").withIndex("by_member", (q) => q.eq("member_id", me.id)).unique();
    const now = Date.now();
    if (a.heartbeat) { if (row) await ctx.db.patch(row._id, { heartbeat_at: now }); return { on: !!row }; }
    if (a.on && row) await ctx.db.patch(row._id, { heartbeat_at: now });
    else if (a.on) { await ctx.db.insert("dispatch_desk", { member_id: me.id, started_at: now, heartbeat_at: now }); await audit(ctx, me, 'console.on'); }
    else if (row) { await ctx.db.delete(row._id); await audit(ctx, me, 'console.off'); }
    return { on: a.on };
  },
});

/** Housekeeping, in bounded batches. Deleting an expired session instantly ends every live subscription that used it. */
export const housekeeping = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const s of await ctx.db.query("sessions").withIndex("by_expiry", (q) => q.lt("expires_at", now)).take(200)) await ctx.db.delete(s._id);
    for (const s of await ctx.db.query("sessions").withIndex("by_expiry", (q) => q.gte("expires_at", now)).take(2000)) if (s.last_seen <= now - SESSION_IDLE) await ctx.db.delete(s._id);
    for (const g of await ctx.db.query("view_grants").withIndex("by_expiry", (q) => q.lt("expires_at", now)).take(500)) await ctx.db.delete(g._id);
    for (const m of await ctx.db.query("messages").withIndex("by_at", (q) => q.lt("at", now - MESSAGE_RETENTION)).take(500)) await ctx.db.delete(m._id);
  },
});

/** Tamper evidence for the audit trail: chain a SHA-256 over each new batch of entries to the previous seal. */
export const sealAudit = internalMutation({
  args: {},
  handler: async (ctx) => {
    const last = (await ctx.db.query("audit_seals").withIndex("by_at").order("desc").take(1))[0];
    const batch = await ctx.db.query("audit_log").withIndex("by_at", (q) => q.gt("at", last?.last_at ?? 0)).take(AUDIT_SEAL_BATCH);
    // Leave the most recent few seconds for the next run so entries written concurrently are never skipped.
    const settled = batch.filter((e) => e.at < Date.now() - 5000);
    if (!settled.length) return;
    const body = settled.map((e) => [e._id, e.at, e.member_id ?? '', e.unit_number ?? '', e.action, e.entity ?? '', e.entity_id ?? '', e.detail ?? ''].join('\u001f')).join('\u001e');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${last?.hash ?? 'genesis'}\u001d${body}`)));
    const tail = settled[settled.length - 1];
    await ctx.db.insert("audit_seals", {
      at: Date.now(), first_at: settled[0].at, last_at: tail.at, last_id: tail._id, count: settled.length, prev: last?.hash ?? 'genesis',
      hash: Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join(''),
    });
  },
});
