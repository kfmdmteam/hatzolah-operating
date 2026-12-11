import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DISPOSITIONS, NATURES, RESPONDER_STATUSES, STATUS_LABEL } from '../../shared.ts';
import { audit, bad, forbidden, HttpError, has, hasEmergencyAccess, isStaff, notFound, requireRole, seesCalls, type Me } from '../auth.ts';
import { alertNewCall } from '../push.ts';
import { config } from '../config.ts';
import { decrypt, decryptJson, encrypt, encryptJson } from '../crypto.ts';
import { notify, q, q1, tx, type Db } from '../db.ts';

const uuid = z.string().uuid();
const short = (max: number) => z.string().trim().max(max).default('');
const detailsSchema = z.object({
  address: z.string().trim().min(1, 'Address is required').max(200),
  apt: short(40), cross_street: short(120), callback_phone: short(40), caller_name: short(80),
  patient_info: short(120), notes: short(2000),
});
const callFields = {
  priority: z.number().int().min(1).max(3),
  nature: z.enum(NATURES),
  zone: short(60),
};
const RANK: Record<string, number> = { dispatched: 1, enroute: 2, on_scene: 3, transporting: 4, at_hospital: 5 };
const OPEN = `status not in ('closed','cancelled')`;

const event = (db: Db, callId: string, me: Me, kind: string, summary: string, note?: string) =>
  db.query('insert into call_events (call_id, member_id, kind, summary, note_enc) values ($1,$2,$3,$4,$5)',
    [callId, me.id, kind, summary, note ? encrypt(note, callId) : null]);

/** Roll responder progress up to the call: status = furthest active responder; first-reached timestamps stick. */
async function recompute(db: Db, callId: string) {
  const rows = (await db.query('select * from call_responders where call_id = $1', [callId])).rows;
  const call = (await db.query('select status from calls where id = $1 for update', [callId])).rows[0];
  const active = rows.filter((r) => r.status !== 'cleared');
  let status = call.status;
  if (status !== 'closed' && status !== 'cancelled') {
    if (active.length) status = active.reduce((a, r) => (RANK[r.status] > RANK[a] ? r.status : a), 'dispatched');
    else if (!rows.length) status = 'pending';
  }
  const first = (col: string) => rows.map((r) => r[col]).filter(Boolean).sort((a, b) => a - b)[0] ?? null;
  await db.query(
    `update calls set status = $2, dispatched_at = coalesce(dispatched_at, $3), enroute_at = coalesce(enroute_at, $4),
        on_scene_at = coalesce(on_scene_at, $5), transporting_at = coalesce(transporting_at, $6),
        at_hospital_at = coalesce(at_hospital_at, $7) where id = $1`,
    [callId, status, first('dispatched_at'), first('enroute_at'), first('on_scene_at'), first('transporting_at'), first('at_hospital_at')],
  );
}

const CALL_COLS = `c.id, c.call_number, c.created_at, c.priority, c.nature, c.zone, c.status, c.disposition, c.hospital_id,
  c.als_requested_at, c.dispatched_at, c.enroute_at, c.on_scene_at, c.transporting_at, c.at_hospital_at, c.closed_at, c.details_enc`;

async function hydrate(me: Me, calls: any[], force = false) {
  if (!calls.length) return [];
  const responders = await q(
    `select r.*, m.unit_number, m.first_name, m.last_name, m.cert_level, v.call_sign
       from call_responders r join members m on m.id = r.member_id left join vehicles v on v.id = r.vehicle_id
      where r.call_id = any($1) order by r.dispatched_at`, [calls.map((c) => c.id)]);
  return calls.map(({ details_enc, ...c }) => {
    const mine = responders.filter((r) => r.call_id === c.id);
    const open = c.status !== 'closed' && c.status !== 'cancelled';
    // Members hear active calls over the radio; closed calls are visible only to their own crew and staff.
    const visible = force || isStaff(me) || (has(me, 'member') && (open || mine.some((r) => r.member_id === me.id)));
    return { ...c, details: visible ? decryptJson(details_enc, c.id) : null, responders: mine };
  });
}

export async function callRoutes(app: FastifyInstance) {
  // Live board: every open call.
  app.get('/api/calls/active', async (req) => ({
    console: await q(`select m.unit_number, m.first_name, m.last_name, s.started_at from dispatch_shifts s join members m on m.id = s.member_id
                       where s.ended_at is null order by s.started_at`),
    calls: !seesCalls(req.me) ? [] : await hydrate(req.me, await q(`select ${CALL_COLS} from calls c where ${OPEN} order by c.priority, c.created_at`)),
  }));

  // History search. Members only ever see calls they responded to.
  app.get('/api/calls', async (req) => {
    const p = z.object({
      from: z.string().date().optional(), to: z.string().date().optional(), nature: z.string().max(60).optional(),
      number: z.string().trim().max(20).optional(), member_id: uuid.optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const where: string[] = [], args: any[] = [];
    const add = (sql: string, v: any) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
    if (p.from) add(`c.created_at >= (?::date)::timestamp at time zone '${config.orgTz}'`, p.from);
    if (p.to) add(`c.created_at < (?::date + 1)::timestamp at time zone '${config.orgTz}'`, p.to);
    if (p.nature) add('c.nature = ?', p.nature);
    if (p.number) add(`c.call_number ilike '%' || ? || '%'`, p.number.replace(/[%_\\]/g, ''));
    const memberId = isStaff(req.me) ? p.member_id : req.me.id;
    if (memberId) add('exists (select 1 from call_responders r where r.call_id = c.id and r.member_id = ?)', memberId);
    args.push(p.limit + 1, p.offset);
    const rows = await q(
      `select ${CALL_COLS} from calls c ${where.length ? 'where ' + where.join(' and ') : ''}
        order by c.created_at desc limit $${args.length - 1} offset $${args.length}`, args);
    const more = rows.length > p.limit;
    const calls = await hydrate(req.me, rows.slice(0, p.limit));
    if (calls.length) await audit(req, 'calls.search', 'call', undefined, { count: calls.length, from: p.from, to: p.to });
    return { calls, more };
  });

  app.get('/api/calls/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const emergency = await hasEmergencyAccess(req.me, 'call', id);
    const [call] = await hydrate(req.me, await q(`select ${CALL_COLS} from calls c where c.id = $1`, [id]), emergency);
    if (!call) throw notFound();
    if (!call.details) throw seesCalls(req.me) ? new HttpError(403, 'You were not on this call. Emergency access requires a documented reason.', 'restricted') : forbidden();
    const events = (await q(
      `select e.id, e.at, e.kind, e.summary, e.note_enc, m.unit_number from call_events e
         left join members m on m.id = e.member_id where e.call_id = $1 order by e.id`, [id],
    )).map(({ note_enc, ...e }) => ({ ...e, note: note_enc ? decrypt(note_enc, id) : null }));
    const pcrs = await q(
      `select p.id, p.status, p.updated_at, p.author_id, m.unit_number as author_unit from pcrs p
         join members m on m.id = p.author_id where p.call_id = $1 order by p.created_at`, [id]);
    await audit(req, emergency && !isStaff(req.me) ? 'call.view.emergency' : 'call.view', 'call', id);
    return { call, events, pcrs };
  });

  app.post('/api/calls', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'dispatcher');
    const body = z.object({ ...callFields, details: detailsSchema }).parse(req.body);
    const id = randomUUID();
    const row = await tx(async (db) => {
      const r = (await db.query(
        `insert into calls (id, call_number, created_by, priority, nature, zone, details_enc)
         values ($1, to_char(now() at time zone $2, 'YY') || '-' || lpad(nextval('call_number_seq')::text, 6, '0'), $3,$4,$5,$6,$7)
         returning id, call_number`,
        [id, config.orgTz, req.me.id, body.priority, body.nature, body.zone, encryptJson(body.details, id)])).rows[0];
      await event(db, id, req.me, 'created', `Call created - ${body.nature}, priority ${body.priority}`);
      await audit(req, 'call.create', 'call', id, { call_number: r.call_number }, db);
      await notify(db, 'calls');
      return r;
    });
    // Alert phones after the call is safely stored; a failed alert must never fail the call.
    alertNewCall({ id, call_number: row.call_number, priority: body.priority, nature: body.nature, details: body.details })
      .catch((err) => req.log.error({ err: err.message }, 'call alert failed'));
    return row;
  });

  app.patch('/api/calls/:id', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'dispatcher');
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ ...callFields, details: detailsSchema }).parse(req.body);
    await tx(async (db) => {
      const r = await db.query(`update calls set priority=$2, nature=$3, zone=$4, details_enc=$5 where id=$1 and ${OPEN}`,
        [id, body.priority, body.nature, body.zone, encryptJson(body.details, id)]);
      if (!r.rowCount) throw bad('Call not found or already closed');
      await event(db, id, req.me, 'updated', 'Call details updated');
      await audit(req, 'call.update', 'call', id, undefined, db);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  // Dispatcher assigns a member; or a member marks themselves responding.
  app.post('/api/calls/:id/responders', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ member_id: uuid.optional(), vehicle_id: uuid.nullish() }).parse(req.body ?? {});
    const memberId = body.member_id ?? req.me.id;
    const self = memberId === req.me.id;
    if (!self) requireRole(req, 'admin', 'supervisor', 'dispatcher');
    await tx(async (db) => {
      const call = (await db.query(`select id from calls where id = $1 and ${OPEN} for update`, [id])).rows[0];
      if (!call) throw bad('Call not found or already closed');
      const m = (await db.query(`select unit_number from members where id = $1 and active and 'member' = any(roles)`, [memberId])).rows[0];
      if (!m) throw bad(self ? 'Only responding members can go on a call' : 'That person is not a responding member');
      const status = self ? 'enroute' : 'dispatched';
      const ins = await db.query(
        `insert into call_responders (call_id, member_id, vehicle_id, status, enroute_at)
         values ($1,$2,$3,$4, case when $4 = 'enroute' then now() end)
         on conflict (call_id, member_id) do update set status = excluded.status, cleared_at = null,
           vehicle_id = coalesce(excluded.vehicle_id, call_responders.vehicle_id),
           enroute_at = coalesce(call_responders.enroute_at, excluded.enroute_at)
         where call_responders.status = 'cleared'`,
        [id, memberId, body.vehicle_id ?? null, status]);
      if (!ins.rowCount) throw bad(`${m.unit_number} is already on this call`);
      await recompute(db, id);
      await event(db, id, req.me, 'responder', self ? `${m.unit_number} responding` : `${m.unit_number} dispatched`);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  app.post('/api/calls/:id/responders/:memberId/status', async (req) => {
    const { id, memberId } = z.object({ id: uuid, memberId: uuid }).parse(req.params);
    const { status, vehicle_id } = z.object({ status: z.enum(RESPONDER_STATUSES), vehicle_id: uuid.nullish() }).parse(req.body);
    if (memberId !== req.me.id) requireRole(req, 'admin', 'supervisor', 'dispatcher');
    await tx(async (db) => {
      const call = (await db.query(`select id from calls where id = $1 and ${OPEN} for update`, [id])).rows[0];
      if (!call) throw bad('Call not found or already closed');
      // `status` is a validated enum value, so it is safe as a column prefix.
      const stamp = status === 'dispatched' ? '' : `, ${status}_at = coalesce(${status}_at, now())`;
      const r = (await db.query(
        `update call_responders r set status = $3, vehicle_id = coalesce($4, r.vehicle_id) ${stamp}
          from members m where r.call_id = $1 and r.member_id = $2 and m.id = r.member_id returning m.unit_number`,
        [id, memberId, status, vehicle_id ?? null])).rows[0];
      if (!r) throw bad('That member is not on this call');
      await recompute(db, id);
      await event(db, id, req.me, 'status', `${r.unit_number} ${STATUS_LABEL[status].toLowerCase()}`);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  app.post('/api/calls/:id/notes', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
    const call = await q1(
      `select c.status, exists (select 1 from call_responders r where r.call_id = c.id and r.member_id = $2) as on_call
         from calls c where c.id = $1`, [id, req.me.id]);
    if (!call) throw notFound();
    if (!isStaff(req.me) && !call.on_call) throw forbidden();
    await tx(async (db) => {
      await event(db, id, req.me, 'note', 'Note added', text);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  app.post('/api/calls/:id/close', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({
      cancel: z.boolean().default(false), disposition: z.enum(DISPOSITIONS).optional(), hospital_id: uuid.nullish(),
    }).parse(req.body);
    if (!body.cancel && !body.disposition) throw bad('Choose a disposition');
    await tx(async (db) => {
      const call = (await db.query(
        `select c.id, exists (select 1 from call_responders r where r.call_id = c.id and r.member_id = $2 and r.status <> 'cleared') as on_call
           from calls c where c.id = $1 and ${OPEN} for update of c`, [id, req.me.id])).rows[0];
      if (!call) throw bad('Call not found or already closed');
      // Crew on the call may close it; cancelling is a dispatch decision.
      if (!isStaff(req.me) && (body.cancel || !call.on_call)) throw forbidden();
      await db.query(`update call_responders set status = 'cleared', cleared_at = coalesce(cleared_at, now()) where call_id = $1`, [id]);
      await recompute(db, id);
      await db.query('update calls set status = $2, disposition = $3, hospital_id = $4, closed_at = now() where id = $1',
        [id, body.cancel ? 'cancelled' : 'closed', body.cancel ? 'Cancelled' : body.disposition, body.cancel ? null : body.hospital_id ?? null]);
      await event(db, id, req.me, 'closed', body.cancel ? 'Call cancelled' : `Call closed - ${body.disposition}`);
      await audit(req, body.cancel ? 'call.cancel' : 'call.close', 'call', id, undefined, db);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  // Requests for other resources. ALS is tracked for statistics; all are time-stamped on the timeline.
  app.post('/api/calls/:id/requests', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { kind } = z.object({ kind: z.enum(['ALS / paramedics', 'Police', 'Fire department', 'Additional units', 'Mutual aid ambulance']) }).parse(req.body);
    await tx(async (db) => {
      const call = (await db.query(
        `select exists (select 1 from call_responders r where r.call_id = c.id and r.member_id = $2 and r.status <> 'cleared') as on_call
           from calls c where c.id = $1 and ${OPEN} for update of c`, [id, req.me.id])).rows[0];
      if (!call) throw bad('Call not found or already closed');
      if (!isStaff(req.me) && !call.on_call) throw forbidden();
      if (kind === 'ALS / paramedics') await db.query('update calls set als_requested_at = coalesce(als_requested_at, now()) where id = $1', [id]);
      await event(db, id, req.me, 'request', `${kind} requested`);
      await notify(db, 'calls');
    });
    return { ok: true };
  });

  app.post('/api/calls/:id/reopen', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'dispatcher');
    const { id } = z.object({ id: uuid }).parse(req.params);
    await tx(async (db) => {
      const r = await db.query(
        `update calls set status = 'pending', disposition = null, closed_at = null where id = $1 and status in ('closed','cancelled')`, [id]);
      if (!r.rowCount) throw bad('Call is not closed');
      await event(db, id, req.me, 'reopened', 'Call reopened');
      await audit(req, 'call.reopen', 'call', id, undefined, db);
      await notify(db, 'calls');
    });
    return { ok: true };
  });
}
