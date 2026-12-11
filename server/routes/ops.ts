// Day-to-day operations: dispatch console, messaging, phone alerts, fleet, stock, credentials.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CME_CATEGORIES, CREDENTIAL_KINDS, STOCK_REASONS, VEHICLE_LOG_KINDS } from '../../shared.ts';
import { audit, bad, forbidden, has, isStaff, notFound, requireRole, seesCalls } from '../auth.ts';
import { config } from '../config.ts';
import { decrypt, encrypt } from '../crypto.ts';
import { notify, q, q1, tx } from '../db.ts';
import { alertRecipients, pushTo } from '../push.ts';

const uuid = z.string().uuid();
const idParam = z.object({ id: uuid });
const numId = z.object({ id: z.coerce.number().int() });
const date = z.string().date().nullable().default(null);
const unique = (e: any, msg: string) => { if (e?.code === '23505') throw bad(msg); throw e; };

export async function opsRoutes(app: FastifyInstance) {
  // ---- Dispatch console: who is on the desk right now
  app.post('/api/dispatch/console', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'dispatcher');
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    await tx(async (db) => {
      if (on) await db.query('insert into dispatch_shifts (member_id) values ($1) on conflict do nothing', [req.me.id]);
      else await db.query('update dispatch_shifts set ended_at = now() where member_id = $1 and ended_at is null', [req.me.id]);
      await audit(req, on ? 'console.on' : 'console.off', 'member', req.me.id, undefined, db);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  // ---- Dispatch <-> members channel
  app.get('/api/messages', async (req) => {
    if (!seesCalls(req.me)) throw forbidden();
    const rows = await q(
      `select g.id, g.at, g.urgent, g.text_enc, m.unit_number, m.first_name, (m.roles && array['dispatcher']) as from_dispatch
         from messages g join members m on m.id = g.author_id where g.at > now() - interval '7 days' order by g.id desc limit 100`);
    return { messages: rows.reverse().map(({ text_enc, ...r }) => ({ ...r, text: decrypt(text_enc, 'message') })) };
  });
  app.post('/api/messages', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    if (!seesCalls(req.me)) throw forbidden();
    const b = z.object({ text: z.string().trim().min(1).max(1000), urgent: z.boolean().default(false) }).parse(req.body);
    if (b.urgent && !isStaff(req.me)) throw bad('Only dispatch can send an alert to all phones');
    await tx(async (db) => {
      await db.query('insert into messages (author_id, urgent, text_enc) values ($1,$2,$3)', [req.me.id, b.urgent, encrypt(b.text, 'message')]);
      await notify(db, 'messages');
    });
    if (b.urgent) {
      await audit(req, 'message.alert');
      pushTo(await alertRecipients(req.me.id), { title: `Dispatch (${req.me.unit_number})`, body: b.text, url: '/', tag: 'dispatch-msg', urgent: true })
        .catch((err) => req.log.error({ err: err.message }, 'message alert failed'));
    }
    return { ok: true };
  });

  // ---- Phone alerts
  app.get('/api/push', async (req) => ({
    publicKey: config.vapid?.publicKey ?? null,
    devices: (await q1('select count(*)::int as n from push_subscriptions where member_id = $1', [req.me.id])).n,
    alerts: (await q1('select alerts from members where id = $1', [req.me.id])).alerts,
  }));
  app.post('/api/push/subscribe', async (req) => {
    const b = z.object({
      endpoint: z.string().url().max(1000).startsWith('https://'), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
    }).parse(req.body);
    await q(
      `insert into push_subscriptions (endpoint, member_id, p256dh, auth, user_agent) values ($1,$2,$3,$4,$5)
       on conflict (endpoint) do update set member_id = excluded.member_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      [b.endpoint, req.me.id, b.keys.p256dh, b.keys.auth, String(req.headers['user-agent'] ?? '').slice(0, 300)]);
    await audit(req, 'push.subscribed');
    return { ok: true };
  });
  app.post('/api/push/unsubscribe', async (req) => {
    const { endpoint } = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
    await q('delete from push_subscriptions where endpoint = $1 and member_id = $2', [endpoint, req.me.id]);
    return { ok: true };
  });
  app.put('/api/push/alerts', async (req) => {
    const { alerts } = z.object({ alerts: z.enum(['all', 'on_duty', 'off']) }).parse(req.body);
    await q('update members set alerts = $2 where id = $1', [req.me.id, alerts]);
    return { ok: true };
  });
  app.post('/api/push/test', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    if (!config.vapid) throw bad('Phone alerts are not configured on this server yet (VAPID keys missing)');
    return pushTo([req.me.id], { title: 'Test alert', body: 'Call alerts are working on this device.', url: '/', tag: 'test' });
  });

  // ---- Fleet
  app.get('/api/fleet', async () => ({
    vehicles: await q(
      `select v.*, (select max(at) from vehicle_logs l where l.vehicle_id = v.id and l.kind = 'check') as last_check,
              (select count(*)::int from vehicle_logs l where l.vehicle_id = v.id and not l.ok and l.resolved_at is null) as open_issues
         from vehicles v order by v.call_sign`),
    logs: await q(
      `select l.*, v.call_sign, m.unit_number from vehicle_logs l join vehicles v on v.id = l.vehicle_id join members m on m.id = l.member_id
        where l.at > now() - interval '60 days' or (not l.ok and l.resolved_at is null) order by l.id desc limit 200`),
  }));
  app.post('/api/vehicles/:id/logs', async (req) => {
    requireRole(req, 'admin', 'service', 'member', 'supervisor');
    const { id } = idParam.parse(req.params);
    const b = z.object({
      kind: z.enum(VEHICLE_LOG_KINDS), ok: z.boolean().default(true), odometer: z.number().int().min(0).max(9_999_999).nullable().default(null),
      notes: z.string().trim().max(2000).default(''),
    }).parse(req.body);
    if (!b.ok && !b.notes) throw bad('Describe the problem');
    await tx(async (db) => {
      if (!(await db.query('select 1 from vehicles where id = $1', [id])).rowCount) throw notFound();
      await db.query('insert into vehicle_logs (vehicle_id, member_id, kind, ok, odometer, notes) values ($1,$2,$3,$4,$5,$6)',
        [id, req.me.id, b.kind, b.kind === 'issue' ? false : b.ok, b.odometer, b.notes]);
      await notify(db, 'fleet');
    });
    return { ok: true };
  });
  app.post('/api/vehicle-logs/:id/resolve', async (req) => {
    requireRole(req, 'admin', 'service');
    const { id } = numId.parse(req.params);
    const r = await q1('update vehicle_logs set resolved_at = now(), resolved_by = $2 where id = $1 and not ok and resolved_at is null returning id', [id, req.me.id]);
    if (!r) throw notFound();
    await notify({ query: (t, p) => q(t, p) as any }, 'fleet');
    return { ok: true };
  });

  // ---- Stock
  app.get('/api/stock', async () => {
    const [locations, items, levels] = await Promise.all([
      q(`select l.*, v.call_sign from stock_locations l left join vehicles v on v.id = l.vehicle_id order by l.name`),
      q('select * from stock_items order by category, name'),
      q('select * from stock_levels'),
    ]);
    return { locations, items, levels };
  });
  app.get('/api/stock/moves', async (req) => {
    const p = z.object({ item_id: uuid.optional(), location_id: uuid.optional() }).parse(req.query);
    return {
      moves: await q(
        `select s.id, s.at, s.delta, s.qty_after, s.reason, s.note, i.name as item, l.name as location, m.unit_number
           from stock_moves s join stock_items i on i.id = s.item_id join stock_locations l on l.id = s.location_id join members m on m.id = s.member_id
          where ($1::uuid is null or s.item_id = $1) and ($2::uuid is null or s.location_id = $2) order by s.id desc limit 200`,
        [p.item_id ?? null, p.location_id ?? null]),
    };
  });
  const itemSchema = z.object({
    name: z.string().trim().min(1).max(120), category: z.string().trim().min(1).max(60).default('General'),
    unit: z.string().trim().min(1).max(20).default('each'), active: z.boolean().default(true),
  });
  app.post('/api/stock/items', async (req) => {
    requireRole(req, 'admin', 'service');
    const b = itemSchema.parse(req.body);
    const r = await q1('insert into stock_items (name, category, unit, active) values ($1,$2,$3,$4) returning id', [b.name, b.category, b.unit, b.active])
      .catch((e) => unique(e, 'An item with that name already exists'));
    await notify({ query: (t, p) => q(t, p) as any }, 'stock');
    return r;
  });
  app.patch('/api/stock/items/:id', async (req) => {
    requireRole(req, 'admin', 'service');
    const { id } = idParam.parse(req.params);
    const b = itemSchema.parse(req.body);
    const r = await q1('update stock_items set name=$2, category=$3, unit=$4, active=$5 where id=$1 returning id', [id, b.name, b.category, b.unit, b.active])
      .catch((e) => unique(e, 'An item with that name already exists'));
    if (!r) throw notFound();
    await notify({ query: (t, p) => q(t, p) as any }, 'stock');
    return { ok: true };
  });
  app.post('/api/stock/locations', async (req) => {
    requireRole(req, 'admin', 'service');
    const b = z.object({ name: z.string().trim().min(1).max(80), vehicle_id: uuid.nullable().default(null) }).parse(req.body);
    const r = await q1('insert into stock_locations (name, vehicle_id) values ($1,$2) returning id', [b.name, b.vehicle_id])
      .catch((e) => unique(e, 'A location with that name already exists'));
    await notify({ query: (t, p) => q(t, p) as any }, 'stock');
    return r;
  });
  // Every change in quantity is a recorded movement. `set_qty` is a physical count; `delta` adds or removes.
  app.post('/api/stock/moves', async (req) => {
    requireRole(req, 'admin', 'service', 'member', 'supervisor');
    const b = z.object({
      item_id: uuid, location_id: uuid, delta: z.number().int().min(-100000).max(100000).optional(), set_qty: z.number().int().min(0).max(100000).optional(),
      reason: z.enum(STOCK_REASONS), note: z.string().trim().max(300).default(''),
      min_qty: z.number().int().min(0).max(100000).optional(), expires_on: z.string().date().nullable().optional(),
    }).parse(req.body);
    const manager = has(req.me, 'admin', 'service');
    // Crews record what they used; counts, restocks and par levels belong to the service unit.
    if (!manager && (b.reason !== 'used' || b.set_qty !== undefined || b.min_qty !== undefined || b.expires_on !== undefined || (b.delta ?? 0) >= 0))
      throw bad('Members can only record items used. Ask a service member to restock or recount.');
    if ((b.delta === undefined) === (b.set_qty === undefined) && b.min_qty === undefined && b.expires_on === undefined) throw bad('Give a quantity change or a counted quantity');
    return tx(async (db) => {
      await db.query('insert into stock_levels (item_id, location_id) values ($1,$2) on conflict do nothing', [b.item_id, b.location_id])
        .catch((e) => { if (e.code === '23503') throw bad('Unknown item or location'); throw e; });
      const cur = (await db.query('select qty from stock_levels where item_id = $1 and location_id = $2 for update', [b.item_id, b.location_id])).rows[0];
      const next = b.set_qty ?? cur.qty + (b.delta ?? 0);
      if (next < 0) throw bad(`Only ${cur.qty} on hand at this location`);
      await db.query(
        `update stock_levels set qty = $3, min_qty = coalesce($4, min_qty), expires_on = case when $5 then $6::date else expires_on end, updated_at = now()
          where item_id = $1 and location_id = $2`, [b.item_id, b.location_id, next, b.min_qty ?? null, b.expires_on !== undefined, b.expires_on ?? null]);
      if (next !== cur.qty)
        await db.query('insert into stock_moves (member_id, item_id, location_id, delta, qty_after, reason, note) values ($1,$2,$3,$4,$5,$6,$7)',
          [req.me.id, b.item_id, b.location_id, next - cur.qty, next, b.reason, b.note]);
      await notify(db, 'stock');
      return { qty: next };
    });
  });

  // ---- Credentials / certificates
  const canSeeCreds = (req: any, memberId: string) => memberId === req.me.id || has(req.me, 'admin', 'supervisor', 'board');
  app.get('/api/members/:id/credentials', async (req) => {
    const { id } = idParam.parse(req.params);
    if (!canSeeCreds(req, id)) throw forbidden();
    return { credentials: await q('select * from credentials where member_id = $1 order by expires_on nulls last, kind', [id]) };
  });
  app.post('/api/members/:id/credentials', async (req) => {
    requireRole(req, 'admin', 'supervisor');
    const { id } = idParam.parse(req.params);
    const b = z.object({
      kind: z.enum(CREDENTIAL_KINDS), number: z.string().trim().max(60).default(''), issued_on: date, expires_on: date, notes: z.string().trim().max(300).default(''),
    }).parse(req.body);
    if (!(await q1('select 1 as x from members where id = $1', [id]))) throw notFound();
    await q('insert into credentials (member_id, kind, number, issued_on, expires_on, notes) values ($1,$2,$3,$4,$5,$6)', [id, b.kind, b.number, b.issued_on, b.expires_on, b.notes]);
    await audit(req, 'credential.add', 'member', id, { kind: b.kind, expires_on: b.expires_on });
    return { ok: true };
  });
  app.delete('/api/credentials/:id', async (req) => {
    requireRole(req, 'admin', 'supervisor');
    const { id } = numId.parse(req.params);
    const r = await q1('delete from credentials where id = $1 returning member_id, kind', [id]);
    if (!r) throw notFound();
    await audit(req, 'credential.remove', 'member', r.member_id, { kind: r.kind });
    return { ok: true };
  });

  // ---- CME. Members log their own hours; a supervisor verifies them. Verified entries are locked to the member.
  app.get('/api/cme', async (req) => {
    const p = z.object({ member_id: uuid.optional(), from: z.string().date().optional() }).parse(req.query);
    const overseer = has(req.me, 'admin', 'supervisor', 'board');
    const memberId = overseer ? p.member_id ?? null : req.me.id;
    const from = p.from ?? `${new Date().getFullYear() - 2}-01-01`;
    return {
      from,
      records: await q(
        `select c.*, m.unit_number, v.unit_number as verifier from cme_records c join members m on m.id = c.member_id
           left join members v on v.id = c.verified_by where ($1::uuid is null or c.member_id = $1) and c.completed_on >= $2
          order by c.completed_on desc, c.id desc limit 1000`, [memberId, from]),
      totals: !overseer ? [] : await q(
        `select m.id, m.unit_number, m.first_name || ' ' || m.last_name as name, m.cert_level, m.cert_expires,
                coalesce(sum(c.hours), 0)::float as hours, coalesce(sum(c.hours) filter (where c.verified_by is not null), 0)::float as verified
           from members m left join cme_records c on c.member_id = m.id and c.completed_on >= $1
          where m.active and 'member' = any(m.roles) group by m.id order by m.unit_number`, [from]),
    };
  });
  app.post('/api/cme', async (req) => {
    const b = z.object({
      member_id: uuid.optional(), completed_on: z.string().date(), topic: z.string().trim().min(2).max(200), category: z.enum(CME_CATEGORIES),
      hours: z.number().positive().max(100), provider: z.string().trim().max(120).default(''),
    }).parse(req.body);
    const manager = has(req.me, 'admin', 'supervisor');
    const memberId = b.member_id ?? req.me.id;
    if (memberId !== req.me.id && !manager) throw forbidden();
    if (b.completed_on > new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) throw bad('Completion date is in the future');
    await q('insert into cme_records (member_id, completed_on, topic, category, hours, provider, verified_by) values ($1,$2,$3,$4,$5,$6,$7)',
      [memberId, b.completed_on, b.topic, b.category, b.hours, b.provider, manager && memberId !== req.me.id ? req.me.id : null])
      .catch((e) => { if (e.code === '23503') throw bad('Member not found'); throw e; });
    return { ok: true };
  });
  app.post('/api/cme/:id/verify', async (req) => {
    requireRole(req, 'admin', 'supervisor');
    const { id } = numId.parse(req.params);
    const r = await q1('update cme_records set verified_by = $2 where id = $1 and verified_by is null and member_id <> $2 returning member_id', [id, req.me.id]);
    if (!r) throw bad('Already verified, or this is your own entry (someone else must verify it)');
    await audit(req, 'cme.verified', 'member', r.member_id);
    return { ok: true };
  });
  app.delete('/api/cme/:id', async (req) => {
    const { id } = numId.parse(req.params);
    const r = await q1(
      `delete from cme_records where id = $1 and ($3 or (member_id = $2 and verified_by is null)) returning id`, [id, req.me.id, has(req.me, 'admin', 'supervisor')]);
    if (!r) throw bad('Verified entries can only be removed by a supervisor');
    return { ok: true };
  });
}
