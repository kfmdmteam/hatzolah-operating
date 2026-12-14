import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { audit, bad, guard, guardAction } from "./lib/access";
import { MAX_MEMBERS, MAX_PUSH_DEVICES_PER_MEMBER } from "./lib/limits";

export const status = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const subs = await ctx.db.query("push_subscriptions").withIndex("by_member", (q) => q.eq("member_id", me.id)).take(MAX_PUSH_DEVICES_PER_MEMBER + 1);
    return { publicKey: process.env.VAPID_PUBLIC_KEY ?? null, devices: subs.length, alerts: (await ctx.db.get(me.id))!.alerts };
  },
});

export const subscribe = mutation({
  args: { token: v.string(), endpoint: v.string(), p256dh: v.string(), auth: v.string(), user_agent: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (!/^https:\/\/[^\s]{1,1000}$/.test(a.endpoint) || a.p256dh.length > 200 || a.auth.length > 100) bad('Invalid device registration');
    const row = { endpoint: a.endpoint, member_id: me.id, p256dh: a.p256dh, auth: a.auth, user_agent: (a.user_agent ?? '').slice(0, 300), created_at: Date.now() };
    const existing = await ctx.db.query("push_subscriptions").withIndex("by_endpoint", (q) => q.eq("endpoint", a.endpoint)).unique();
    if (existing) { await ctx.db.replace(existing._id, row); return null; }
    const mine = await ctx.db.query("push_subscriptions").withIndex("by_member", (q) => q.eq("member_id", me.id)).take(MAX_PUSH_DEVICES_PER_MEMBER + 1);
    if (mine.length >= MAX_PUSH_DEVICES_PER_MEMBER) await ctx.db.delete(mine.sort((x, y) => x.created_at - y.created_at)[0]._id); // oldest device drops off
    await ctx.db.insert("push_subscriptions", row);
    await audit(ctx, me, 'push.subscribed');
    return null;
  },
});
export const unsubscribe = mutation({
  args: { token: v.string(), endpoint: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const row = await ctx.db.query("push_subscriptions").withIndex("by_endpoint", (q) => q.eq("endpoint", a.endpoint)).unique();
    if (row && row.member_id === me.id) await ctx.db.delete(row._id);
    return null;
  },
});
export const setAlerts = mutation({
  args: { token: v.string(), alerts: v.union(v.literal('all'), v.literal('on_duty'), v.literal('off')) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    await ctx.db.patch(me.id, { alerts: a.alerts });
    return null;
  },
});
export const test = action({
  args: { token: v.string() },
  handler: async (ctx, a): Promise<{ sent: number; failed: number }> => {
    const { me } = await guardAction(ctx, a.token);
    if (!process.env.VAPID_PUBLIC_KEY) bad('Phone alerts are not configured on this deployment yet (alert keys missing)');
    return await ctx.runAction(internal.pushNode.deliver, { audience: 'member', member_id: me.id, attempt: 1, final: true, alert: { title: 'Test alert', body: 'Call alerts are working on this device.', url: '/', tag: 'test' } });
  },
});

/**
 * Who gets an alert.
 *  call:       responding members by their own preference (always / only while available)
 *  escalation: every responding member who has not switched alerts off, on duty or not, plus dispatch and supervisors
 *  desk:       dispatchers, supervisors and administrators
 *  message:    like "call", except the sender
 */
export const targets = internalQuery({
  args: { audience: v.string(), member_id: v.optional(v.id("members")), exclude: v.optional(v.id("members")), endpoints: v.optional(v.array(v.string())) },
  handler: async (ctx, a) => {
    const members = a.audience === 'member' ? [await ctx.db.get(a.member_id!)] : await ctx.db.query("members").take(MAX_MEMBERS);
    const out: { endpoint: string; p256dh: string; auth: string }[] = [];
    for (const m of members) {
      if (!m || !m.active || m._id === a.exclude) continue;
      const responder = m.roles.includes('member'), deskRole = m.roles.some((r) => r === 'dispatcher' || r === 'supervisor' || r === 'admin');
      const wanted = a.audience === 'member' ? true
        : a.audience === 'desk' ? deskRole
        : a.audience === 'escalation' ? (responder && m.alerts !== 'off') || deskRole
        : responder && (m.alerts === 'all' || (m.alerts === 'on_duty' && m.on_duty));
      if (!wanted) continue;
      for (const s of await ctx.db.query("push_subscriptions").withIndex("by_member", (q) => q.eq("member_id", m._id)).take(MAX_PUSH_DEVICES_PER_MEMBER))
        if (!a.endpoints || a.endpoints.includes(s.endpoint)) out.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
    }
    return out;
  },
});

export const record = internalMutation({
  args: { call_id: v.optional(v.id("calls")), sent: v.number(), failed: v.number(), dead: v.array(v.string()) },
  handler: async (ctx, a) => {
    for (const endpoint of a.dead.slice(0, 500)) {
      const row = await ctx.db.query("push_subscriptions").withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint)).unique();
      if (row) await ctx.db.delete(row._id);
    }
    const c = a.call_id ? await ctx.db.get(a.call_id) : null;
    if (c) await ctx.db.patch(c._id, { alert: { sent: c.alert.sent + a.sent, failed: a.failed, attempts: c.alert.attempts + 1, last_at: Date.now() } });
  },
});
