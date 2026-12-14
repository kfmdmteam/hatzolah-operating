"use node";
// Phone alerts (Web Push). The payload is encrypted to keys held only by the device (RFC 8291),
// so the relaying push service (Apple / Google / Mozilla) cannot read the address.
import { v } from "convex/values";
import * as webpush from "web-push";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { PUSH_ATTEMPTS, PUSH_RETRY_DELAY, PUSH_TIMEOUT } from "./lib/limits";

const alertV = v.object({ title: v.string(), body: v.string(), url: v.string(), tag: v.string(), urgent: v.optional(v.boolean()) });

export const deliver = internalAction({
  args: {
    audience: v.string(), alert: alertV, attempt: v.number(), call_id: v.optional(v.id("calls")), member_id: v.optional(v.id("members")),
    exclude: v.optional(v.id("members")), endpoints: v.optional(v.array(v.string())), final: v.optional(v.boolean()),
  },
  handler: async (ctx, a): Promise<{ sent: number; failed: number }> => {
    const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) return { sent: 0, failed: 0 }; // alerts not configured: the board and deadline alarms still work
    webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? 'mailto:admin@example.org', pub, priv);
    const subs = await ctx.runQuery(internal.push.targets, { audience: a.audience, member_id: a.member_id, exclude: a.exclude, endpoints: a.endpoints });
    const payload = JSON.stringify(a.alert);
    const dead: string[] = [], retry: string[] = [];
    let sent = 0;
    // All devices in parallel, each with its own timeout: one slow push service cannot delay the others.
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
          { TTL: a.alert.urgent ? 300 : 3600, urgency: a.alert.urgent ? 'high' : 'normal', timeout: PUSH_TIMEOUT });
        sent++;
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) dead.push(s.endpoint); // device unsubscribed or app removed
        else retry.push(s.endpoint);
      }
    }));
    await ctx.runMutation(internal.push.record, { call_id: a.call_id, sent, failed: retry.length, dead });
    // Bounded retry with back-off for transient failures only, and only to the devices that failed.
    if (retry.length && a.attempt < PUSH_ATTEMPTS && !a.final)
      await ctx.scheduler.runAfter(PUSH_RETRY_DELAY[a.attempt], internal.pushNode.deliver, { ...a, attempt: a.attempt + 1, endpoints: retry.slice(0, 2000) });
    return { sent, failed: retry.length };
  },
});
