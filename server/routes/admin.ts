import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CERT_LEVELS, ROLES } from '../../shared.ts';
import { audit, bad, has, isStaff, notFound, requireRole } from '../auth.ts';
import { hashPassword, tempPassword } from '../crypto.ts';
import { notify, q, q1, tx } from '../db.ts';

const uuid = z.string().uuid();
const idParam = z.object({ id: uuid });
const date = z.string().date().nullable().default(null);
const memberSchema = z.object({
  unit_number: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9-]+$/, 'Unit number may contain letters, digits and dashes only'),
  first_name: z.string().trim().min(1).max(80), last_name: z.string().trim().min(1).max(80),
  phone: z.string().trim().max(40).default(''), email: z.union([z.literal(''), z.string().trim().email().max(200)]).default(''),
  roles: z.array(z.enum(ROLES)).min(1, 'Choose at least one role').max(ROLES.length).transform((r) => [...new Set(r)]), hipaa_training_on: date, cert_level: z.enum(CERT_LEVELS), cert_expires: date, cpr_expires: date, active: z.boolean().default(true),
});
const unique = (e: any, msg: string) => { if (e?.code === '23505') throw bad(msg); throw e; };

export async function adminRoutes(app: FastifyInstance) {
  // Roster. Everyone sees who is on duty and how to reach them; credential/compliance fields are staff-only.
  app.get('/api/members', async (req) => {
    const admin = has(req.me, 'admin', 'supervisor', 'board', 'privacy');
    const rows = await q(
      `select m.id, m.unit_number, m.first_name, m.last_name, m.phone, m.roles, m.cert_level, m.hipaa_training_on, m.policy_ack_at, m.last_login_at, m.active, m.on_duty, m.duty_updated_at,
              m.email, m.cert_expires, m.cpr_expires, m.totp_enabled, m.must_change_password, (m.locked_until > now()) as locked,
              exists (select 1 from call_responders r join calls c on c.id = r.call_id
                       where r.member_id = m.id and r.status <> 'cleared' and c.status not in ('closed','cancelled')) as busy
         from members m ${admin ? '' : 'where m.active'} order by m.active desc, m.unit_number`);
    return {
      members: admin ? rows : rows.map(({ email, cert_expires, cpr_expires, totp_enabled, must_change_password, locked, hipaa_training_on, policy_ack_at, last_login_at, ...m }) => m),
    };
  });

  app.post('/api/members', async (req) => {
    requireRole(req, 'admin');
    const b = memberSchema.parse(req.body);
    const password = tempPassword();
    const row = await tx(async (db) => {
      const r = (await db.query(
        `insert into members (unit_number, first_name, last_name, phone, email, roles, cert_level, cert_expires, cpr_expires, active, password_hash, hipaa_training_on)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [b.unit_number, b.first_name, b.last_name, b.phone, b.email, b.roles, b.cert_level, b.cert_expires, b.cpr_expires, b.active, await hashPassword(password), b.hipaa_training_on],
      ).catch((e) => unique(e, 'That unit number is already in use'))).rows[0];
      await audit(req, 'member.create', 'member', r.id, { unit: b.unit_number, roles: b.roles }, db);
      await notify(db, 'members');
      return r;
    });
    return { id: row.id, temp_password: password };
  });

  app.patch('/api/members/:id', async (req) => {
    requireRole(req, 'admin');
    const { id } = idParam.parse(req.params);
    const b = memberSchema.parse(req.body);
    await tx(async (db) => {
      const old = (await db.query('select roles, active from members where id = $1 for update', [id])).rows[0];
      if (!old) throw notFound();
      if (old.roles.includes('admin') && old.active && (!b.roles.includes('admin') || !b.active)) {
        if (id === req.me.id) throw bad('You cannot remove your own admin access');
        const others = (await db.query(`select count(*)::int as n from members where 'admin' = any(roles) and active and id <> $1`, [id])).rows[0].n;
        if (!others) throw bad('At least one active admin is required');
      }
      await db.query(
        `update members set unit_number=$2, first_name=$3, last_name=$4, phone=$5, email=$6, roles=$7, cert_level=$8, cert_expires=$9,
                cpr_expires=$10, active=$11, hipaa_training_on=$12, on_duty = on_duty and $11 and 'member' = any($7) where id=$1`,
        [id, b.unit_number, b.first_name, b.last_name, b.phone, b.email, b.roles, b.cert_level, b.cert_expires, b.cpr_expires, b.active, b.hipaa_training_on],
      ).catch((e) => unique(e, 'That unit number is already in use'));
      // A role change or deactivation takes effect immediately, not at next login.
      if (!b.active || [...b.roles].sort().join() !== [...old.roles].sort().join()) await db.query('delete from sessions where member_id = $1', [id]);
      await audit(req, 'member.update', 'member', id, { roles: b.roles, active: b.active, roles_were: old.roles }, db);
      await notify(db, 'members');
    });
    return { ok: true };
  });

  app.post('/api/members/:id/reset-password', async (req) => {
    requireRole(req, 'admin');
    const { id } = idParam.parse(req.params);
    const { reset_totp } = z.object({ reset_totp: z.boolean().default(false) }).parse(req.body ?? {});
    const password = tempPassword();
    await tx(async (db) => {
      const r = await db.query(
        `update members set password_hash = $2, must_change_password = true, failed_logins = 0, locked_until = null,
                totp_enabled = totp_enabled and not $3, totp_secret_enc = case when $3 then null else totp_secret_enc end where id = $1`,
        [id, await hashPassword(password), reset_totp]);
      if (!r.rowCount) throw notFound();
      await db.query('delete from sessions where member_id = $1', [id]);
      await audit(req, 'member.reset_password', 'member', id, { reset_totp }, db);
    });
    return { temp_password: password };
  });

  app.put('/api/members/:id/duty', async (req) => {
    const { id } = idParam.parse(req.params);
    const { on_duty } = z.object({ on_duty: z.boolean() }).parse(req.body);
    if (id !== req.me.id && !isStaff(req.me)) requireRole(req, 'admin');
    await tx(async (db) => {
      const r = await db.query(`update members set on_duty = $2, duty_updated_at = now() where id = $1 and active and 'member' = any(roles)`, [id, on_duty]);
      if (!r.rowCount) throw bad('Only responding members can be on duty');
      await notify(db, 'members');
    });
    return { ok: true };
  });

  app.get('/api/lookups', async () => {
    const [vehicles, hospitals, zones] = await Promise.all([
      q('select * from vehicles order by call_sign'),
      q('select * from hospitals order by name'),
      q(`select distinct zone from calls where zone <> '' and created_at > now() - interval '1 year' order by 1 limit 100`),
    ]);
    return { vehicles, hospitals, zones: zones.map((z) => z.zone) };
  });

  const vehicleSchema = z.object({
    call_sign: z.string().trim().min(1).max(30), kind: z.string().trim().max(40).default('Ambulance'),
    station: z.string().trim().max(80).default(''), in_service: z.boolean().default(true),
  });
  app.post('/api/vehicles', async (req) => {
    requireRole(req, 'admin', 'service');
    const b = vehicleSchema.parse(req.body);
    const r = await q1('insert into vehicles (call_sign, kind, station, in_service) values ($1,$2,$3,$4) returning id',
      [b.call_sign, b.kind, b.station, b.in_service]).catch((e) => unique(e, 'That call sign is already in use'));
    await audit(req, 'vehicle.create', 'vehicle', r.id, { call_sign: b.call_sign });
    return r;
  });
  app.patch('/api/vehicles/:id', async (req) => {
    requireRole(req, 'admin', 'service');
    const { id } = idParam.parse(req.params);
    const b = vehicleSchema.parse(req.body);
    const r = await q1('update vehicles set call_sign=$2, kind=$3, station=$4, in_service=$5 where id=$1 returning id',
      [id, b.call_sign, b.kind, b.station, b.in_service]).catch((e) => unique(e, 'That call sign is already in use'));
    if (!r) throw notFound();
    await audit(req, 'vehicle.update', 'vehicle', id, b);
    return { ok: true };
  });

  const hospitalSchema = z.object({ name: z.string().trim().min(1).max(120), code: z.string().trim().max(20).default(''), active: z.boolean().default(true) });
  app.post('/api/hospitals', async (req) => {
    requireRole(req, 'admin');
    const b = hospitalSchema.parse(req.body);
    const r = await q1('insert into hospitals (name, code, active) values ($1,$2,$3) returning id', [b.name, b.code, b.active])
      .catch((e) => unique(e, 'That hospital already exists'));
    await audit(req, 'hospital.create', 'hospital', r.id, { name: b.name });
    return r;
  });
  app.patch('/api/hospitals/:id', async (req) => {
    requireRole(req, 'admin');
    const { id } = idParam.parse(req.params);
    const b = hospitalSchema.parse(req.body);
    const r = await q1('update hospitals set name=$2, code=$3, active=$4 where id=$1 returning id', [id, b.name, b.code, b.active])
      .catch((e) => unique(e, 'That hospital already exists'));
    if (!r) throw notFound();
    await audit(req, 'hospital.update', 'hospital', id, b);
    return { ok: true };
  });

  app.get('/api/audit', async (req) => {
    requireRole(req, 'admin', 'privacy');
    const p = z.object({
      before: z.coerce.number().int().optional(), unit: z.string().trim().max(20).optional(), action: z.string().trim().max(40).optional(),
      entity_id: z.string().trim().max(60).optional(),
    }).parse(req.query);
    const rows = await q(
      `select id, at, unit_number, action, entity, entity_id, ip, detail from audit_log
        where ($1::bigint is null or id < $1) and ($2::text is null or upper(unit_number) = upper($2))
          and ($3::text is null or action like $3 || '%') and ($4::text is null or entity_id = $4)
        order by id desc limit 200`, [p.before ?? null, p.unit || null, p.action?.replace(/[%_\\]/g, '') || null, p.entity_id || null]);
    return { rows };
  });
}
