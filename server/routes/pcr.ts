import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PCR_OUTCOMES } from '../../shared.ts';
import { audit, bad, forbidden, has, hasEmergencyAccess, HttpError, isReviewer, notFound, requireRole } from '../auth.ts';
import { decrypt, decryptJson, encrypt, encryptJson } from '../crypto.ts';
import { notify, q, q1, tx } from '../db.ts';

const uuid = z.string().uuid();
const s = (max = 200) => z.string().trim().max(max).default('');
const num = z.number().finite().min(0).max(1000).nullable().default(null);

// Lenient shape used for drafts; completeness is enforced at submit time.
export const pcrSchema = z.object({
  patient: z.object({
    first_name: s(80), last_name: s(80), dob: s(10), age: num, sex: z.enum(['', 'M', 'F', 'Other / unknown']).default(''),
    address: s(), phone: s(40), weight_kg: num,
  }).prefault({}),
  history: z.object({ chief_complaint: s(), hpi: s(4000), pmh: s(2000), medications: s(2000), allergies: s(1000) }).prefault({}),
  assessment: z.object({ loc: s(40), skin: s(), pupils: s(), impression: s(), exam: s(4000) }).prefault({}),
  vitals: z.array(z.object({
    time: s(5), bp: s(12), pulse: num, resp: num, spo2: num, glucose: num, temp: num, pain: num, gcs: num,
  })).max(60).default([]),
  treatments: z.array(z.object({
    time: s(5), kind: z.enum(['Procedure', 'Medication']).default('Procedure'), name: s(), dose: s(60), route: s(40), by: s(20), response: s(),
  })).max(100).default([]),
  narrative: s(20000),
  disposition: z.object({
    outcome: z.enum(['', ...PCR_OUTCOMES]).default(''), hospital_id: uuid.nullable().default(null), received_by: s(80),
    refusal_capacity: z.boolean().default(false), refusal_risks: z.boolean().default(false), refusal_witness: s(80),
  }).prefault({}),
  signatures: z.object({ crew: s(80), patient: s(80), patient_unable_reason: s() }).prefault({}),
});
export type PcrData = z.infer<typeof pcrSchema>;

export function problems(d: PcrData): string[] {
  const p: string[] = [];
  if (!d.patient.last_name && !d.patient.first_name) p.push('Patient name (enter "Unknown" if not obtainable)');
  if (d.patient.age === null && !d.patient.dob) p.push('Patient age or date of birth');
  if (!d.history.chief_complaint) p.push('Chief complaint');
  if (!d.assessment.impression) p.push('Primary impression');
  if (d.narrative.length < 20) p.push('Narrative');
  if (!d.disposition.outcome) p.push('Disposition');
  if (d.disposition.outcome === 'Transported' && !d.disposition.hospital_id) p.push('Destination hospital');
  if (d.disposition.outcome !== 'Pronounced on scene' && !d.vitals.length && d.disposition.outcome !== 'RMA / refusal')
    p.push('At least one set of vital signs');
  if (d.disposition.outcome === 'RMA / refusal') {
    if (!d.disposition.refusal_capacity) p.push('Refusal: confirm the patient has decision-making capacity');
    if (!d.disposition.refusal_risks) p.push('Refusal: confirm risks were explained');
    if (!d.signatures.patient && !d.signatures.patient_unable_reason) p.push('Refusal: patient signature, or the reason it could not be obtained');
  }
  if (!d.signatures.crew) p.push('Crew member signature');
  return p;
}

function ageGroup(d: PcrData): string | null {
  let a = d.patient.age;
  if (a === null && /^\d{4}-\d{2}-\d{2}$/.test(d.patient.dob)) a = (Date.now() - Date.parse(d.patient.dob)) / 31_557_600_000;
  if (a === null || !Number.isFinite(a)) return null;
  return a < 1 ? 'Under 1' : a < 13 ? '1-12' : a < 18 ? '13-17' : a < 40 ? '18-39' : a < 65 ? '40-64' : a < 80 ? '65-79' : '80+';
}
const facets = (d: PcrData) => [d.disposition.outcome || null, d.disposition.hospital_id, d.assessment.impression || null, ageGroup(d)];

async function load(req: FastifyRequest, id: string) {
  const p = await q1(
    `select p.*, c.call_number, c.nature, c.created_at as call_at, m.unit_number as author_unit,
            exists (select 1 from call_responders r where r.call_id = p.call_id and r.member_id = $2) as on_call
       from pcrs p join calls c on c.id = p.call_id join members m on m.id = p.author_id where p.id = $1`, [id, req.me.id]);
  if (!p) throw notFound();
  const reviewer = isReviewer(req.me);
  // Minimum necessary: the crew on the call and clinical reviewers. Dispatchers do not read PCRs.
  let emergency = false;
  if (!reviewer && p.author_id !== req.me.id && !p.on_call) {
    emergency = await hasEmergencyAccess(req.me, 'pcr', id);
    if (!emergency) throw has(req.me, 'member', 'dispatcher')
      ? new HttpError(403, 'You were not on this call. Emergency access requires a documented reason.', 'restricted') : forbidden();
  }
  return { p, reviewer, emergency, canEdit: p.author_id === req.me.id && (p.status === 'draft' || p.status === 'returned') };
}

export async function pcrRoutes(app: FastifyInstance) {
  app.get('/api/pcrs', async (req) => {
    const { scope } = z.object({ scope: z.enum(['mine', 'review', 'all']).default('mine') }).parse(req.query);
    if (scope !== 'mine') requireRole(req, 'admin', 'supervisor');
    const where = scope === 'mine' ? 'p.author_id = $1' : scope === 'review' ? `p.status = 'submitted'` : 'true';
    const pcrs = await q(
      `select p.id, p.status, p.updated_at, p.submitted_at, p.outcome, c.id as call_id, c.call_number, c.nature, c.created_at as call_at,
              m.unit_number as author_unit, m.first_name || ' ' || m.last_name as author_name
         from pcrs p join calls c on c.id = p.call_id join members m on m.id = p.author_id
        where ${where} order by p.updated_at desc limit 200`, scope === 'mine' ? [req.me.id] : []);
    // Closed calls this member ran that still have no report at all.
    const missing = scope !== 'mine' ? [] : await q(
      `select c.id, c.call_number, c.nature, c.created_at from calls c
         join call_responders r on r.call_id = c.id and r.member_id = $1
        where c.status = 'closed' and c.created_at > now() - interval '30 days'
          and c.disposition not in ('No patient found', 'Cancelled en route', 'False alarm')
          and not exists (select 1 from pcrs p where p.call_id = c.id) order by c.created_at desc`, [req.me.id]);
    return { pcrs, missing };
  });

  app.post('/api/calls/:id/pcrs', async (req) => {
    const { id: callId } = z.object({ id: uuid }).parse(req.params);
    const call = await q1(
      `select c.status, exists (select 1 from call_responders r where r.call_id = c.id and r.member_id = $2) as on_call
         from calls c where c.id = $1`, [callId, req.me.id]);
    if (!call) throw notFound();
    if (call.status === 'cancelled') throw bad('Cancelled calls do not take a PCR');
    if (!call.on_call && !isReviewer(req.me)) throw forbidden();
    const id = randomUUID();
    await tx(async (db) => {
      await db.query('insert into pcrs (id, call_id, author_id, data_enc) values ($1,$2,$3,$4)',
        [id, callId, req.me.id, encryptJson(pcrSchema.parse({}), id)]);
      await audit(req, 'pcr.create', 'pcr', id, { call_id: callId }, db);
      await notify(db, 'pcrs');
    });
    return { id };
  });

  app.get('/api/pcrs/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { p, reviewer, canEdit, emergency } = await load(req, id);
    const addenda = (await q(
      `select a.id, a.at, a.text_enc, m.unit_number from pcr_addenda a join members m on m.id = a.author_id where a.pcr_id = $1 order by a.id`, [id],
    )).map(({ text_enc, ...a }) => ({ ...a, text: decrypt(text_enc, id) }));
    await audit(req, emergency ? 'pcr.view.emergency' : 'pcr.view', 'pcr', id);
    return {
      id: p.id, call_id: p.call_id, call_number: p.call_number, nature: p.nature, call_at: p.call_at, status: p.status, version: p.version,
      author_id: p.author_id, author_unit: p.author_unit, updated_at: p.updated_at, submitted_at: p.submitted_at, reviewed_at: p.reviewed_at,
      review_note: p.review_note_enc ? decrypt(p.review_note_enc, id) : null,
      data: pcrSchema.parse(decryptJson(p.data_enc, id)), addenda, canEdit, canReview: reviewer && p.status === 'submitted' && p.author_id !== req.me.id,
      canAddendum: p.status === 'approved',
    };
  });

  app.put('/api/pcrs/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ version: z.number().int(), data: pcrSchema }).parse(req.body);
    const { canEdit } = await load(req, id);
    if (!canEdit) throw forbidden();
    // Optimistic lock: a stale tab can never silently overwrite newer charting.
    const r = await q1(
      `update pcrs set data_enc = $3, version = version + 1, updated_at = now(), outcome = $4, hospital_id = $5, impression = $6, age_group = $7
        where id = $1 and version = $2 and status in ('draft','returned') returning version`,
      [id, body.version, encryptJson(body.data, id), ...facets(body.data)]);
    if (!r) throw new HttpError(409, 'This report was changed elsewhere. Reload it before saving again.', 'conflict');
    await audit(req, 'pcr.save', 'pcr', id, { version: r.version });
    return { version: r.version };
  });

  app.post('/api/pcrs/:id/submit', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { p, canEdit } = await load(req, id);
    if (!canEdit) throw forbidden();
    const missing = problems(pcrSchema.parse(decryptJson(p.data_enc, id)));
    if (missing.length) throw new HttpError(422, `Still needed before submitting: ${missing.join('; ')}`, 'incomplete');
    await tx(async (db) => {
      await db.query(`update pcrs set status = 'submitted', submitted_at = now(), updated_at = now() where id = $1`, [id]);
      await audit(req, 'pcr.submit', 'pcr', id, undefined, db);
      await notify(db, 'pcrs');
    });
    return { ok: true };
  });

  app.post('/api/pcrs/:id/review', async (req) => {
    requireRole(req, 'admin', 'supervisor');
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ decision: z.enum(['approve', 'return']), note: z.string().trim().max(2000).default('') }).parse(req.body);
    const { p } = await load(req, id);
    if (p.status !== 'submitted') throw bad('This report is not awaiting review');
    if (p.author_id === req.me.id) throw bad('You cannot review your own report');
    if (body.decision === 'return' && !body.note) throw bad('Say what needs to be corrected');
    await tx(async (db) => {
      await db.query('update pcrs set status = $2, reviewed_by = $3, reviewed_at = now(), review_note_enc = $4, updated_at = now() where id = $1',
        [id, body.decision === 'approve' ? 'approved' : 'returned', req.me.id, body.note ? encrypt(body.note, id) : null]);
      await audit(req, `pcr.${body.decision}`, 'pcr', id, undefined, db);
      await notify(db, 'pcrs');
    });
    return { ok: true };
  });

  // Approved reports are locked; corrections are appended, never edited in.
  app.post('/api/pcrs/:id/addenda', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { text } = z.object({ text: z.string().trim().min(1).max(5000) }).parse(req.body);
    const { p, reviewer } = await load(req, id);
    if (p.status !== 'approved') throw bad('Addenda can only be added to approved reports');
    if (!reviewer && p.author_id !== req.me.id) throw forbidden();
    await tx(async (db) => {
      await db.query('insert into pcr_addenda (pcr_id, author_id, text_enc) values ($1,$2,$3)', [id, req.me.id, encrypt(text, id)]);
      await audit(req, 'pcr.addendum', 'pcr', id, undefined, db);
    });
    return { ok: true };
  });

  app.post('/api/pcrs/:id/printed', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await load(req, id);
    await audit(req, 'pcr.print', 'pcr', id);
    return { ok: true };
  });

  app.delete('/api/pcrs/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { p } = await load(req, id);
    if (p.status !== 'draft' || (p.author_id !== req.me.id && !has(req.me, 'admin'))) throw bad('Only your own drafts can be deleted');
    await tx(async (db) => {
      await db.query('delete from pcrs where id = $1', [id]);
      await audit(req, 'pcr.delete', 'pcr', id, { call_id: p.call_id }, db);
      await notify(db, 'pcrs');
    });
    return { ok: true };
  });
}
