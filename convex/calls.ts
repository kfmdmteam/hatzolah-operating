import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { DISPOSITIONS, NATURES, STATUS_LABEL } from "../shared";
import { audit, bad, fail, forbidden, guard, has, hasEmergencyAccess, isStaff, issueGrant, notFound, orgParts, requireGrant, seesCalls, type Guarded, type Me } from "./lib/access";
import { decrypt, decryptJson, encrypt, encryptJson } from "./lib/crypto";
import { deriveCallStatus, isOpen, responderTransition, type CallStatus, type ResponderStatus } from "./lib/fsm";
import { DEADLINE, DESK_TIMEOUT, MAX_ALARMS_PER_CALL, MAX_EVENTS_PER_CALL, MAX_OPEN_CALLS, MAX_PAGE, MAX_RESPONDERS_PER_CALL, SEC } from "./lib/limits";
import { bumpDay, bumpMember, histAdd, HIST_DURATION, HIST_RESPONSE, inc } from "./lib/rollup";
import { responderStatusV } from "./schema";

const text = (s: string | undefined, max: number) => {
  const t = (s ?? '').trim();
  if (t.length > max) bad(`Text is too long (limit ${max} characters)`);
  return t;
};
const detailsV = v.object({
  address: v.string(), apt: v.optional(v.string()), cross_street: v.optional(v.string()), callback_phone: v.optional(v.string()),
  caller_name: v.optional(v.string()), patient_info: v.optional(v.string()), notes: v.optional(v.string()),
});
type Details = { address: string; apt: string; cross_street: string; callback_phone: string; caller_name: string; patient_info: string; notes: string };
function cleanDetails(d: any): Details {
  const out = { address: text(d.address, 200), apt: text(d.apt, 40), cross_street: text(d.cross_street, 120), callback_phone: text(d.callback_phone, 40),
    caller_name: text(d.caller_name, 80), patient_info: text(d.patient_info, 120), notes: text(d.notes, 2000) };
  if (!out.address) bad('Address is required');
  return out;
}
function checkFields(priority: number, nature: string) {
  if (![1, 2, 3].includes(priority)) bad('Priority must be 1, 2 or 3');
  if (!(NATURES as readonly string[]).includes(nature)) bad('Choose the nature of the call from the list');
}

export async function addEvent(ctx: MutationCtx, call: Doc<"calls">, who: Me | null, kind: string, summary: string, note?: string) {
  const seq = call.event_seq + 1;
  if (seq > MAX_EVENTS_PER_CALL) bad('This call has reached its event limit; close it and open a new call');
  const id = await ctx.db.insert("call_events", { call_id: call._id, seq, at: Date.now(), member_id: who?.id, unit_number: who?.unit_number ?? 'SYSTEM', kind, summary });
  if (note) await ctx.db.patch(id, { note_enc: await encrypt(note, id) });
  await ctx.db.patch(call._id, { event_seq: seq });
  call.event_seq = seq;
}

const respondersOf = (ctx: QueryCtx, call_id: Id<"calls">) =>
  ctx.db.query("call_responders").withIndex("by_call", (q) => q.eq("call_id", call_id)).take(MAX_RESPONDERS_PER_CALL);

/** Roll unit progress up to the call, record first-reached times and response-time statistics, and clear satisfied alarms. */
export async function recompute(ctx: MutationCtx, call: Doc<"calls">) {
  const rows = await respondersOf(ctx, call._id);
  const first = (k: 'dispatched_at' | 'enroute_at' | 'on_scene_at' | 'transporting_at' | 'at_hospital_at') => {
    const ts = rows.map((r) => r[k]).filter((x): x is number => typeof x === 'number');
    return ts.length ? Math.min(...ts) : undefined;
  };
  const patch: Partial<Doc<"calls">> = { status: deriveCallStatus(call.status as CallStatus, rows.map((r) => r.status)) };
  for (const k of ['dispatched_at', 'enroute_at', 'on_scene_at', 'transporting_at', 'at_hospital_at'] as const)
    if (call[k] === undefined && first(k) !== undefined) patch[k] = first(k);
  if (patch.enroute_at) await bumpDay(ctx, call.day, (d) => ({ roll_hist: histAdd(d.roll_hist, patch.enroute_at! - call.created_at, HIST_RESPONSE) }));
  if (patch.on_scene_at) await bumpDay(ctx, call.day, (d) => ({ scene_hist: histAdd(d.scene_hist, patch.on_scene_at! - call.created_at, HIST_RESPONSE) }));
  const merged = { ...call, ...patch };
  const active = rows.filter((r) => r.status !== 'cleared').length;
  const satisfied = (kind: string) => (kind === 'unassigned' && active > 0) || (kind === 'not_enroute' && !!merged.enroute_at) || (kind === 'not_on_scene' && !!merged.on_scene_at) || kind === 'unit_silent';
  if (call.alarms.some((a) => !a.cleared_at && satisfied(a.kind)))
    patch.alarms = call.alarms.map((a) => (!a.cleared_at && satisfied(a.kind) ? { ...a, cleared_at: Date.now() } : a));
  await ctx.db.patch(call._id, patch);
  Object.assign(call, patch);
}

async function shape(ctx: QueryCtx, me: Me, c: Doc<"calls">, withDetails: boolean) {
  const rs = await respondersOf(ctx, c._id);
  const responders = await Promise.all(rs.map(async (r) => {
    const m = await ctx.db.get(r.member_id), veh = r.vehicle_id ? await ctx.db.get(r.vehicle_id) : null;
    const { _id, _creationTime, call_open, ...rest } = r;
    return { ...rest, unit_number: m?.unit_number ?? '?', first_name: m?.first_name ?? '', last_name: m?.last_name ?? '', cert_level: m?.cert_level ?? '', call_sign: veh?.call_sign ?? null };
  }));
  const { _id, _creationTime, details_enc, request_id, created_by, event_seq, open, ...rest } = c;
  return { id: _id, ...rest, details: withDetails ? await decryptJson<Details>(details_enc, _id) : null, responders, mine: responders.some((r) => r.member_id === me.id) };
}

// ---- The live board: one consistent snapshot of every open call, who is on the desk, and system alarms.
export const board = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const now = Date.now();
    const desk = await ctx.db.query("dispatch_desk").take(20);
    const console_ = await Promise.all(desk.filter((d) => d.heartbeat_at > now - DESK_TIMEOUT).map(async (d) => {
      const m = await ctx.db.get(d.member_id);
      return { unit_number: m?.unit_number ?? '?', first_name: m?.first_name ?? '', started_at: d.started_at };
    }));
    const system = (await ctx.db.query("system_alarms").withIndex("by_kind").order("desc").take(20)).filter((s) => !s.cleared_at).map((s) => ({ kind: s.kind, at: s.at, detail: s.detail }));
    if (!seesCalls(me)) return { now, console: console_, system, calls: [], deadlines: DEADLINE };
    const open = await ctx.db.query("calls").withIndex("by_open", (q) => q.eq("open", true)).take(MAX_OPEN_CALLS); // ordered by priority, then age
    return { now, console: console_, system, calls: await Promise.all(open.map((c) => shape(ctx, me, c, true))), deadlines: DEADLINE };
  },
});

// ---- History: de-identified rows only. Seeing an address means opening the call, which is audited.
export const history = query({
  args: { token: v.string(), from: v.optional(v.string()), to: v.optional(v.string()), nature: v.optional(v.string()), number: v.optional(v.string()), before: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (!seesCalls(me)) return { calls: [], more: false };
    let rows: Doc<"calls">[];
    const before = a.before ?? Number.MAX_SAFE_INTEGER;
    if (!isStaff(me)) { // members only ever see calls they ran
      const mine = await ctx.db.query("call_responders").withIndex("by_member", (q) => q.eq("member_id", me.id).lt("dispatched_at", before)).order("desc").take(MAX_PAGE * 2);
      rows = (await Promise.all(mine.map((r) => ctx.db.get(r.call_id)))).filter((c): c is Doc<"calls"> => !!c);
    } else if (a.number?.trim()) {
      const n = a.number.trim().slice(0, 20);
      rows = await ctx.db.query("calls").withIndex("by_number", (q) => q.gte("call_number", n).lt("call_number", n + '￿')).order("desc").take(MAX_PAGE);
    } else {
      rows = await ctx.db.query("calls").withIndex("by_created", (q) => q.lt("created_at", before)).order("desc").take(MAX_PAGE * 4);
    }
    const hit = rows.filter((c) => (!a.from || c.day >= a.from) && (!a.to || c.day <= a.to) && (!a.nature || c.nature === a.nature) && c.created_at < before);
    const page = hit.slice(0, MAX_PAGE / 2);
    return { calls: await Promise.all(page.map((c) => shape(ctx, me, c, false))), more: hit.length > page.length || rows.length >= MAX_PAGE * 2 };
  },
});

async function mayOpen(ctx: QueryCtx | MutationCtx, me: Me, c: Doc<"calls">): Promise<'yes' | 'emergency' | 'restricted' | 'no'> {
  if (isStaff(me)) return 'yes';
  if (has(me, 'member')) {
    if (c.open) return 'yes'; // active calls are broadcast to all responding members
    const on = (await respondersOf(ctx, c._id)).some((r) => r.member_id === me.id);
    if (on) return 'yes';
    return (await hasEmergencyAccess(ctx, me, 'call', c._id)) ? 'emergency' : 'restricted';
  }
  return 'no';
}

/** Step 1 of viewing a call: checks access, writes the audit entry, issues a short-lived grant. */
export const open = mutation({
  args: { token: v.string(), id: v.id("calls") },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token);
    const c = await ctx.db.get(a.id);
    if (!c) notFound();
    const may = await mayOpen(ctx, g.me, c!);
    if (may === 'no') forbidden();
    if (may === 'restricted') fail('restricted', 'You were not on this call. Emergency access requires a documented reason.');
    await issueGrant(ctx, g, 'call', a.id, may === 'emergency');
    return null;
  },
});
/** Step 2: the live view. Refuses without the grant from step 1. */
export const detail = query({
  args: { token: v.string(), id: v.id("calls") },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token);
    const c = await ctx.db.get(a.id);
    if (!c) notFound();
    await requireGrant(ctx, g, 'call', a.id);
    const events = await ctx.db.query("call_events").withIndex("by_call", (q) => q.eq("call_id", a.id)).take(MAX_EVENTS_PER_CALL);
    const pcrs = await ctx.db.query("pcrs").withIndex("by_call", (q) => q.eq("call_id", a.id)).take(20);
    return {
      call: await shape(ctx, g.me, c!, true),
      events: await Promise.all(events.map(async (e) => ({ id: e._id, seq: e.seq, at: e.at, kind: e.kind, summary: e.summary, unit_number: e.unit_number, note: e.note_enc ? await decrypt(e.note_enc, e._id) : null }))),
      pcrs: await Promise.all(pcrs.map(async (p) => ({ id: p._id, status: p.status, updated_at: p.updated_at, author_id: p.author_id, author_unit: (await ctx.db.get(p.author_id))?.unit_number ?? '?' }))),
    };
  },
});

export const create = mutation({
  args: { token: v.string(), request_id: v.string(), priority: v.number(), nature: v.string(), zone: v.optional(v.string()), details: detailsV },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher'] });
    if (a.request_id.length < 8 || a.request_id.length > 64) bad('Invalid request id');
    // Idempotent: a retry or double-tap of the same form returns the call that was already created.
    const dup = await ctx.db.query("calls").withIndex("by_request", (q) => q.eq("request_id", a.request_id)).unique();
    if (dup) return { id: dup._id, call_number: dup.call_number, duplicate: true };
    checkFields(a.priority, a.nature);
    const details = cleanDetails(a.details), zone = text(a.zone, 60);
    const openNow = await ctx.db.query("calls").withIndex("by_open", (q) => q.eq("open", true)).take(MAX_OPEN_CALLS);
    if (openNow.length >= MAX_OPEN_CALLS) bad(`The board is full (${MAX_OPEN_CALLS} open calls). Close finished calls first.`);
    const now = Date.now(), t = orgParts(now);
    const key = `call-${t.year2}`;
    const counter = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", key)).unique();
    const n = (counter?.n ?? 0) + 1;
    if (counter) await ctx.db.patch(counter._id, { n }); else await ctx.db.insert("counters", { name: key, n });
    const call_number = `${t.year2}-${String(n).padStart(6, '0')}`;
    const id = await ctx.db.insert("calls", {
      request_id: a.request_id, call_number, created_at: now, created_by: me.id, priority: a.priority, nature: a.nature, zone, details_enc: '',
      status: 'pending', open: true, event_seq: 0, needs_pcr: false, day: t.day, alarms: [], alert: { sent: 0, failed: 0, attempts: 0 },
    });
    await ctx.db.patch(id, { details_enc: await encryptJson(details, id) });
    const call = (await ctx.db.get(id))!;
    await addEvent(ctx, call, me, 'created', `Call created - ${a.nature}, priority ${a.priority}`);
    await audit(ctx, me, 'call.create', 'call', id, { call_number });
    await bumpDay(ctx, t.day, (d) => ({
      calls: d.calls + 1, by_nature: inc(d.by_nature, a.nature), by_zone: inc(d.by_zone, zone), by_priority: inc(d.by_priority, `Priority ${a.priority}`),
      by_hour: d.by_hour.map((x, h) => (h === t.hour ? x + 1 : x)),
    }));
    // Scheduled in the same transaction as the insert: the alert and every deadline timer exist if and only if the call does.
    await ctx.scheduler.runAfter(0, internal.pushNode.deliver, {
      audience: 'call', call_id: id, attempt: 1,
      alert: { title: `P${a.priority} ${a.nature}`, body: [details.address, details.apt && `Apt ${details.apt}`, details.cross_street && `x ${details.cross_street}`, details.patient_info].filter(Boolean).join(' · '), url: `/calls/${id}`, tag: `call-${id}`, urgent: true },
    });
    const p = a.priority - 1;
    for (const ms of new Set([DEADLINE.unassigned[p], DEADLINE.not_enroute[p], DEADLINE.not_on_scene[p]]))
      await ctx.scheduler.runAfter(ms + SEC, internal.watchdog.check, { call_id: id });
    return { id, call_number, duplicate: false };
  },
});

async function openCall(ctx: MutationCtx, id: Id<"calls">) {
  const c = await ctx.db.get(id);
  if (!c || !c.open) bad('Call not found or already closed');
  return c!;
}
const onCall = async (ctx: QueryCtx, call_id: Id<"calls">, member_id: Id<"members">, activeOnly = false) =>
  (await respondersOf(ctx, call_id)).some((r) => r.member_id === member_id && (!activeOnly || r.status !== 'cleared'));

export const update = mutation({
  args: { token: v.string(), id: v.id("calls"), priority: v.number(), nature: v.string(), zone: v.optional(v.string()), details: detailsV },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher'] });
    const c = await openCall(ctx, a.id);
    checkFields(a.priority, a.nature);
    const zone = text(a.zone, 60);
    await ctx.db.patch(c._id, { priority: a.priority, nature: a.nature, zone, details_enc: await encryptJson(cleanDetails(a.details), c._id) });
    if (c.nature !== a.nature || c.zone !== zone || c.priority !== a.priority)
      await bumpDay(ctx, c.day, (d) => ({
        by_nature: inc(inc(d.by_nature, c.nature, -1), a.nature), by_zone: inc(inc(d.by_zone, c.zone, -1), zone),
        by_priority: inc(inc(d.by_priority, `Priority ${c.priority}`, -1), `Priority ${a.priority}`),
      }));
    await addEvent(ctx, c, me, 'updated', 'Call details updated');
    await audit(ctx, me, 'call.update', 'call', c._id);
    return null;
  },
});

/** Dispatcher assigns a member, or a member marks themselves responding (member_id omitted). */
export const addResponder = mutation({
  args: { token: v.string(), id: v.id("calls"), member_id: v.optional(v.id("members")), vehicle_id: v.optional(v.id("vehicles")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher', 'member'] });
    const target = a.member_id ?? me.id, self = target === me.id;
    if (!self && !isStaff(me)) forbidden();
    const c = await openCall(ctx, a.id);
    const m = await ctx.db.get(target);
    if (!m || !m.active || !m.roles.includes('member')) bad(self ? 'Only responding members can go on a call' : 'That person is not a responding member');
    const rows = await respondersOf(ctx, c._id);
    const existing = rows.find((r) => r.member_id === target);
    const now = Date.now(), status: ResponderStatus = self ? 'enroute' : 'dispatched';
    if (existing && existing.status !== 'cleared') return null; // idempotent
    if (!existing && rows.length >= MAX_RESPONDERS_PER_CALL) bad('This call has the maximum number of units');
    if (existing) await ctx.db.patch(existing._id, { status, cleared_at: undefined, changed_at: now, vehicle_id: a.vehicle_id ?? existing.vehicle_id, enroute_at: existing.enroute_at ?? (self ? now : undefined) });
    else {
      await ctx.db.insert("call_responders", { call_id: c._id, member_id: target, vehicle_id: a.vehicle_id, status, call_open: true, dispatched_at: now, enroute_at: self ? now : undefined, changed_at: now });
      await bumpMember(ctx, target, c.created_at, (s) => ({ calls: s.calls + 1, last_call: Math.max(s.last_call, c.created_at) }));
    }
    await recompute(ctx, c);
    await addEvent(ctx, c, me, 'responder', self ? `${m!.unit_number} responding` : `${m!.unit_number} dispatched`);
    return null;
  },
});

export const setStatus = mutation({
  args: { token: v.string(), id: v.id("calls"), member_id: v.id("members"), status: responderStatusV, vehicle_id: v.optional(v.id("vehicles")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher', 'member'] });
    const byDispatch = a.member_id !== me.id;
    if (byDispatch && !isStaff(me)) forbidden();
    const c = await openCall(ctx, a.id);
    const r = (await respondersOf(ctx, c._id)).find((x) => x.member_id === a.member_id);
    if (!r) bad('That member is not on this call');
    const t = responderTransition(r!.status, a.status, byDispatch);
    if (!t.ok) bad(t.why);
    const now = Date.now();
    const patch: Partial<Doc<"call_responders">> = {};
    if (a.vehicle_id && a.vehicle_id !== r!.vehicle_id) patch.vehicle_id = a.vehicle_id;
    if (t.changed) {
      Object.assign(patch, { status: a.status, changed_at: now });
      const stamp = `${a.status}_at` as 'enroute_at' | 'on_scene_at' | 'transporting_at' | 'at_hospital_at' | 'cleared_at';
      if (a.status !== 'dispatched' && r![stamp] === undefined) patch[stamp] = now; // first time only: times are never rewritten
      if (a.status === 'on_scene' && r!.on_scene_at === undefined)
        await bumpMember(ctx, a.member_id, c.created_at, (s) => ({ arrived: s.arrived + 1, scene_hist: histAdd(s.scene_hist, now - r!.dispatched_at, HIST_RESPONSE) }));
    }
    if (!Object.keys(patch).length) return null; // idempotent repeat
    await ctx.db.patch(r!._id, patch);
    await recompute(ctx, c);
    if (t.changed) await addEvent(ctx, c, me, 'status', `${(await ctx.db.get(a.member_id))?.unit_number} ${STATUS_LABEL[a.status].toLowerCase()}${byDispatch ? ' (set by dispatch)' : ''}`);
    return null;
  },
});

const REQUESTS = ['ALS / paramedics', 'Police', 'Fire department', 'Additional units', 'Mutual aid ambulance'];
export const request = mutation({
  args: { token: v.string(), id: v.id("calls"), kind: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher', 'member'] });
    if (!REQUESTS.includes(a.kind)) bad('Unknown request');
    const c = await openCall(ctx, a.id);
    if (!isStaff(me) && !(await onCall(ctx, c._id, me.id, true))) forbidden();
    if (a.kind === REQUESTS[0] && !c.als_requested_at) {
      await ctx.db.patch(c._id, { als_requested_at: Date.now() });
      await bumpDay(ctx, c.day, (d) => ({ als: d.als + 1 }));
    }
    await addEvent(ctx, c, me, 'request', `${a.kind} requested`);
    return null;
  },
});

export const addNote = mutation({
  args: { token: v.string(), id: v.id("calls"), text: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher', 'member'] });
    const c = await ctx.db.get(a.id);
    if (!c) notFound();
    if (!isStaff(me) && !(await onCall(ctx, c!._id, me.id))) forbidden();
    const note = text(a.text, 2000);
    if (!note) bad('Write a note first');
    await addEvent(ctx, c!, me, 'note', 'Note added', note);
    return null;
  },
});

const NO_PATIENT = ['No patient found', 'Cancelled en route', 'False alarm'];
export const close = mutation({
  args: { token: v.string(), id: v.id("calls"), cancel: v.optional(v.boolean()), disposition: v.optional(v.string()), hospital_id: v.optional(v.id("hospitals")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher', 'member'] });
    const c = await openCall(ctx, a.id);
    const cancel = !!a.cancel;
    if (!cancel && !(DISPOSITIONS as readonly string[]).includes(a.disposition ?? '')) bad('Choose a disposition');
    // The crew on the call may close it; cancelling is a dispatch decision.
    if (!isStaff(me) && (cancel || !(await onCall(ctx, c._id, me.id, true)))) forbidden();
    const now = Date.now();
    for (const r of await respondersOf(ctx, c._id))
      await ctx.db.patch(r._id, { call_open: false, ...(r.status !== 'cleared' ? { status: 'cleared' as const, cleared_at: r.cleared_at ?? now, changed_at: now } : {}) });
    await recompute(ctx, c);
    const disposition = cancel ? 'Cancelled' : a.disposition!;
    const transported = disposition === 'Transported';
    const hospital = transported && a.hospital_id ? await ctx.db.get(a.hospital_id) : null;
    const hasPcr = (await ctx.db.query("pcrs").withIndex("by_call", (q) => q.eq("call_id", c._id)).take(1)).length > 0;
    await ctx.db.patch(c._id, {
      status: cancel ? 'cancelled' : 'closed', open: false, disposition, hospital_id: hospital?._id, closed_at: now,
      needs_pcr: !cancel && !NO_PATIENT.includes(disposition) && !hasPcr, alarms: c.alarms.map((x) => (x.cleared_at ? x : { ...x, cleared_at: now })),
    });
    await bumpDay(ctx, c.day, (d) => ({
      cancelled: d.cancelled + (cancel ? 1 : 0), transported: d.transported + (transported ? 1 : 0), by_disposition: inc(d.by_disposition, disposition),
      by_hospital: hospital ? inc(d.by_hospital, hospital.name) : d.by_hospital, total_hist: cancel ? d.total_hist : histAdd(d.total_hist, now - c.created_at, HIST_DURATION),
    }));
    await addEvent(ctx, c, me, 'closed', cancel ? 'Call cancelled' : `Call closed - ${disposition}`);
    await audit(ctx, me, cancel ? 'call.cancel' : 'call.close', 'call', c._id);
    return null;
  },
});

export const reopen = mutation({
  args: { token: v.string(), id: v.id("calls") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'dispatcher'] });
    const c = await ctx.db.get(a.id);
    if (!c || c.open) bad('Call is not closed');
    const hospital = c!.hospital_id ? await ctx.db.get(c!.hospital_id) : null;
    await bumpDay(ctx, c!.day, (d) => ({ // undo exactly what close() counted
      cancelled: d.cancelled - (c!.status === 'cancelled' ? 1 : 0), transported: d.transported - (c!.disposition === 'Transported' ? 1 : 0),
      by_disposition: inc(d.by_disposition, c!.disposition ?? '', -1), by_hospital: hospital ? inc(d.by_hospital, hospital.name, -1) : d.by_hospital,
      total_hist: c!.status === 'cancelled' ? d.total_hist : histAdd(d.total_hist, c!.closed_at! - c!.created_at, HIST_DURATION, -1),
    }));
    for (const r of await respondersOf(ctx, c!._id)) await ctx.db.patch(r._id, { call_open: true });
    await ctx.db.patch(c!._id, { status: 'pending', open: true, disposition: undefined, hospital_id: undefined, closed_at: undefined, needs_pcr: false });
    const fresh = (await ctx.db.get(c!._id))!;
    await recompute(ctx, fresh);
    await addEvent(ctx, fresh, me, 'reopened', 'Call reopened');
    await audit(ctx, me, 'call.reopen', 'call', c!._id);
    await ctx.scheduler.runAfter(DEADLINE.unassigned[c!.priority - 1] + SEC, internal.watchdog.check, { call_id: c!._id });
    return null;
  },
});
export type { Guarded };
export { MAX_ALARMS_PER_CALL, isOpen };
