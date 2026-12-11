// HIPAA administrative functions: emergency access, accounting of disclosures, incident log, workforce and access reviews.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DISCLOSURE_PURPOSES, POLICY_VERSION, PRIVILEGED_ROLES } from '../../shared.ts';
import { audit, bad, forbidden, has, notFound, requireRole } from '../auth.ts';
import { decrypt, decryptJson, encrypt, encryptJson } from '../crypto.ts';
import { q, q1, tx } from '../db.ts';

const uuid = z.string().uuid();
const EMERGENCY_MINUTES = 60;

export async function privacyRoutes(app: FastifyInstance) {
  // ---- Emergency ("break-glass") access: allowed immediately, always reviewed afterwards.
  app.post('/api/emergency-access', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    const b = z.object({
      entity: z.enum(['call', 'pcr']), entity_id: uuid, reason: z.string().trim().min(15, 'Explain why you need this record (at least a sentence)').max(500),
    }).parse(req.body);
    if (!has(req.me, 'member', 'dispatcher')) throw forbidden();
    if (!(await q1(`select 1 as x from ${b.entity === 'call' ? 'calls' : 'pcrs'} where id = $1`, [b.entity_id]))) throw notFound();
    await tx(async (db) => {
      await db.query(
        `insert into emergency_access (member_id, entity, entity_id, reason, expires_at) values ($1,$2,$3,$4, now() + make_interval(mins => $5))`,
        [req.me.id, b.entity, b.entity_id, b.reason, EMERGENCY_MINUTES]);
      await audit(req, 'emergency.access', b.entity, b.entity_id, { reason: b.reason }, db);
    });
    return { minutes: EMERGENCY_MINUTES };
  });
  app.get('/api/privacy/emergency', async (req) => {
    requireRole(req, 'admin', 'privacy');
    return {
      rows: await q(
        `select e.*, m.unit_number, m.first_name || ' ' || m.last_name as name, r.unit_number as reviewer,
                coalesce(c.call_number, (select c2.call_number from pcrs p join calls c2 on c2.id = p.call_id where p.id = e.entity_id)) as call_number
           from emergency_access e join members m on m.id = e.member_id left join members r on r.id = e.reviewed_by
           left join calls c on e.entity = 'call' and c.id = e.entity_id order by e.reviewed_at is not null, e.id desc limit 200`),
    };
  });
  app.post('/api/privacy/emergency/:id/review', async (req) => {
    requireRole(req, 'admin', 'privacy');
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { note } = z.object({ note: z.string().trim().min(1, 'Record your finding').max(1000) }).parse(req.body);
    const r = await q1(
      `update emergency_access set reviewed_by = $2, reviewed_at = now(), review_note = $3 where id = $1 and reviewed_at is null and member_id <> $2 returning id`,
      [id, req.me.id, note]);
    if (!r) throw bad('Already reviewed, or this is your own access (someone else must review it)');
    await audit(req, 'emergency.reviewed', 'emergency_access', String(id));
    return { ok: true };
  });

  // ---- Accounting of disclosures
  app.post('/api/pcrs/:id/disclosures', async (req) => {
    requireRole(req, 'admin', 'privacy', 'supervisor');
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      disclosed_on: z.string().date(), purpose: z.enum(DISCLOSURE_PURPOSES), recipient: z.string().trim().min(2).max(200),
      recipient_address: z.string().trim().max(300).default(''), description: z.string().trim().min(2, 'Describe what was disclosed').max(1000),
    }).parse(req.body);
    if (!(await q1('select 1 as x from pcrs where id = $1', [id]))) throw notFound();
    const { disclosed_on, purpose, ...details } = b;
    await tx(async (db) => {
      await db.query('insert into disclosures (pcr_id, recorded_by, disclosed_on, purpose, details_enc) values ($1,$2,$3,$4,$5)',
        [id, req.me.id, disclosed_on, purpose, encryptJson(details, id)]);
      await audit(req, 'disclosure.recorded', 'pcr', id, { purpose }, db);
    });
    return { ok: true };
  });
  app.get('/api/privacy/disclosures', async (req) => {
    requireRole(req, 'admin', 'privacy', 'supervisor');
    const { pcr_id } = z.object({ pcr_id: uuid.optional() }).parse(req.query);
    const rows = await q(
      `select d.id, d.pcr_id, d.recorded_at, d.disclosed_on, d.purpose, d.details_enc, m.unit_number as recorded_by, c.call_number
         from disclosures d join members m on m.id = d.recorded_by join pcrs p on p.id = d.pcr_id join calls c on c.id = p.call_id
        where ($1::uuid is null or d.pcr_id = $1) order by d.id desc limit 500`, [pcr_id ?? null]);
    return { rows: rows.map(({ details_enc, ...r }) => ({ ...r, ...decryptJson(details_enc, r.pcr_id) })) };
  });

  // ---- Security incidents. Anyone can (and must) report; the privacy officer manages them.
  app.post('/api/incidents', async (req) => {
    const b = z.object({ title: z.string().trim().min(3).max(160), details: z.string().trim().min(10, 'Describe what happened').max(5000) }).parse(req.body);
    const r = await q1(`insert into incidents (reported_by, title, details_enc) values ($1,$2,'') returning id`, [req.me.id, b.title]);
    await q('update incidents set details_enc = $2 where id = $1', [r.id, encrypt(b.details, r.id)]);
    await audit(req, 'incident.reported', 'incident', r.id);
    return { id: r.id };
  });
  app.get('/api/privacy/incidents', async (req) => {
    requireRole(req, 'admin', 'privacy');
    const rows = await q(
      `select i.*, m.unit_number as reporter from incidents i join members m on m.id = i.reported_by order by i.status = 'closed', i.opened_at desc limit 300`);
    return {
      rows: rows.map(({ details_enc, resolution_enc, ...r }) => ({ ...r, details: decrypt(details_enc, r.id), resolution: resolution_enc ? decrypt(resolution_enc, r.id) : '' })),
    };
  });
  app.patch('/api/privacy/incidents/:id', async (req) => {
    requireRole(req, 'admin', 'privacy');
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      status: z.enum(['open', 'investigating', 'closed']), severity: z.enum(['low', 'medium', 'high']), breach: z.boolean().nullable(),
      resolution: z.string().trim().max(5000).default(''),
    }).parse(req.body);
    if (b.status === 'closed' && (b.breach === null || !b.resolution)) throw bad('Closing needs a breach determination and a written resolution');
    const r = await q1(
      `update incidents set status = $2, severity = $3, breach = $4, resolution_enc = $5,
              closed_at = case when $2 = 'closed' then coalesce(closed_at, now()) end, closed_by = case when $2 = 'closed' then $6::uuid end where id = $1 returning id`,
      [id, b.status, b.severity, b.breach, b.resolution ? encrypt(b.resolution, id) : null, req.me.id]);
    if (!r) throw notFound();
    await audit(req, 'incident.updated', 'incident', id, { status: b.status, severity: b.severity, breach: b.breach });
    return { ok: true };
  });

  // ---- Workforce safeguards: training, agreement, two-step, dormant accounts
  app.get('/api/privacy/workforce', async (req) => {
    requireRole(req, 'admin', 'privacy', 'board');
    const rows = await q(
      `select id, unit_number, first_name || ' ' || last_name as name, roles, active, totp_enabled, hipaa_training_on, policy_ack_at,
              policy_ack_version, last_login_at, must_change_password from members where active order by unit_number`);
    return {
      policyVersion: POLICY_VERSION,
      rows: rows.map((m) => ({
        ...m,
        issues: [
          (!m.hipaa_training_on || Date.parse(m.hipaa_training_on) < Date.now() - 365 * 86_400_000) && 'HIPAA training missing or over 12 months old',
          m.policy_ack_version < POLICY_VERSION && 'Confidentiality agreement not signed',
          !m.totp_enabled && m.roles.some((r: any) => PRIVILEGED_ROLES.includes(r)) && 'Privileged role without two-step verification',
          !m.last_login_at ? 'Has never signed in' : Date.parse(m.last_login_at) < Date.now() - 90 * 86_400_000 && 'No sign-in for 90 days - consider deactivating',
        ].filter(Boolean),
      })),
    };
  });

  // ---- Who is looking at patient information, and how much
  app.get('/api/privacy/access-report', async (req) => {
    requireRole(req, 'admin', 'privacy');
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    return {
      days,
      rows: await q(
        `select * from (select a.unit_number, count(*) filter (where a.action like 'pcr.view%')::int as pcr_views,
                count(distinct a.entity_id) filter (where a.action like 'pcr.view%')::int as pcrs_seen,
                count(*) filter (where a.action like 'call.view%')::int as call_views, count(*) filter (where a.action = 'calls.search')::int as searches,
                count(*) filter (where a.action like '%.emergency' or a.action = 'emergency.access')::int as emergency,
                count(*) filter (where a.action in ('report.export', 'pcr.print'))::int as exports,
                count(*) filter (where a.action = 'login.failed')::int as failed_logins, max(a.at) as last_activity
           from audit_log a where a.at > now() - make_interval(days => $1) and a.unit_number is not null
          group by a.unit_number) t order by pcr_views + call_views desc, unit_number`, [days]),
    };
  });
}
