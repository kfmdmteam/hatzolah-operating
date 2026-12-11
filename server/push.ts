import * as webpush from 'web-push';
import { config } from './config.ts';
import { q } from './db.ts';

if (config.vapid) webpush.setVapidDetails(config.vapid.subject, config.vapid.publicKey, config.vapid.privateKey);

export type Alert = { title: string; body: string; url: string; tag: string; urgent?: boolean };

/**
 * Send an alert to members' phones. The Web Push protocol encrypts the payload to keys held only by the
 * device (RFC 8291), so the push service relaying it (Apple / Google / Mozilla) cannot read the address.
 */
export async function pushTo(memberIds: string[], alert: Alert): Promise<{ sent: number; failed: number }> {
  if (!config.vapid || !memberIds.length) return { sent: 0, failed: 0 };
  const subs = await q('select endpoint, p256dh, auth from push_subscriptions where member_id = any($1)', [memberIds]);
  let sent = 0, failed = 0;
  const dead: string[] = [];
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(alert),
        { TTL: alert.urgent ? 300 : 3600, urgency: alert.urgent ? 'high' : 'normal', timeout: 8000 });
      sent++;
    } catch (e: any) {
      failed++;
      if (e?.statusCode === 404 || e?.statusCode === 410) dead.push(s.endpoint); // phone unsubscribed or app removed
    }
  }));
  if (dead.length) await q('delete from push_subscriptions where endpoint = any($1)', [dead]);
  return { sent, failed };
}

/** Responding members who want alerts right now ("all calls", or "only while on duty"). */
export const alertRecipients = async (exclude?: string) => (await q(
  `select id from members where active and 'member' = any(roles) and (alerts = 'all' or (alerts = 'on_duty' and on_duty)) and id <> coalesce($1, gen_random_uuid())`,
  [exclude ?? null])).map((r) => r.id as string);

export async function alertNewCall(c: { id: string; call_number: string; priority: number; nature: string; details: any }) {
  const d = c.details;
  return pushTo(await alertRecipients(), {
    title: `P${c.priority} ${c.nature}`,
    body: [d.address, d.apt && `Apt ${d.apt}`, d.cross_street && `x ${d.cross_street}`, d.patient_info].filter(Boolean).join(' · '),
    url: `/calls/${c.id}`, tag: `call-${c.id}`, urgent: true,
  });
}
