import { v } from "convex/values";
import { z } from "zod";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { PCR_OUTCOMES } from "../shared";
import { audit, bad, fail, forbidden, guard, has, hasEmergencyAccess, isReviewer, issueGrant, notFound, requireGrant, type Me } from "./lib/access";
import { decrypt, decryptJson, encrypt, encryptJson } from "./lib/crypto";
import { pcrTransition, type PcrStatus } from "./lib/fsm";
import { MAX_RESPONDERS_PER_CALL } from "./lib/limits";
import { bumpDay, bumpMember, inc } from "./lib/rollup";

const s = (max = 200) => z.string().trim().max(max).default('');
const num = z.number().finite().min(0).max(1000).nullable().default(null);
// Lenient shape used for drafts; completeness is enforced at submit time.
export const pcrSchema = z.object({
  patient: z.object({ first_name: s(80), last_name: s(80), dob: s(10), age: num, sex: z.enum(['', 'M', 'F', 'Other / unknown']).default(''), address: s(), phone: s(40), weight_kg: num }).prefault({}),
  history: z.object({ chief_complaint: s(), hpi: s(4000), pmh: s(2000), medications: s(2000), allergies: s(1000) }).prefault({}),
  assessment: z.object({ loc: s(40), skin: s(), pupils: s(), impression: s(), exam: s(4000) }).prefault({}),
  vitals: z.array(z.object({ time: s(5), bp: s(12), pulse: num, resp: num, spo2: num, glucose: num, temp: num, pain: num, gcs: num })).max(60).default([]),
  treatments: z.array(z.object({ time: s(5), kind: z.enum(['Procedure', 'Medication']).default('Procedure'), name: s(), dose: s(60), route: s(40), by: s(20), response: s() })).max(100).default([]),
  narrative: s(20000),
  disposition: z.object({
    outcome: z.enum(['', ...PCR_OUTCOMES]).default(''), hospital_id: z.string().max(64).nullable().default(null), received_by: s(80),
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
  if (!d.vitals.length && d.disposition.outcome !== 'Pronounced on scene' && d.disposition.outcome !== 'RMA / refusal') p.push('At least one set of vital signs');
  if (d.disposition.outcome === 'RMA / refusal') {
    if (!d.disposition.refusal_capacity) p.push('Refusal: confirm the patient has decision-making capacity');
    if (!d.disposition.refusal_risks) p.push('Refusal: confirm risks were explained');
    if (!d.signatures.patient && !d.signatures.patient_unable_reason) p.push('Refusal: patient signature, or the reason it could not be obtained');
  }
  if (!d.signatures.crew) p.push('Crew member signature');
  return p;
}
function ageGroup(d: PcrData, now: number): string | undefined {
  let a = d.patient.age;
  if (a === null && /^\d{4}-\d{2}-\d{2}$/.test(d.patient.dob)) a = (now - Date.parse(d.patient.dob)) / 31_557_600_000;
  if (a === null || !Number.isFinite(a)) return undefined;
  return a < 1 ? 'Under 1' : a < 13 ? '1-12' : a < 18 ? '13-17' : a < 40 ? '18-39' : a < 65 ? '40-64' : a < 80 ? '65-79' : '80+';
}
function parse(raw: unknown): PcrData {
  const r = pcrSchema.safeParse(raw);
  if (!r.success) bad(`${r.error.issues[0].path.join('.')}: ${r.error.issues[0].message}`);
  return r.data!;
}

const onCall = async (ctx: QueryCtx, call_id: Id<"calls">, member_id: Id<"members">) =>
  (await ctx.db.query("call_responders").withIndex("by_call", (q) => q.eq("call_id", call_id)).take(MAX_RESPONDERS_PER_CALL)).some((r) => r.member_id === member_id);

// Minimum necessary: the crew on the call and clinical reviewers. Dispatchers do not read reports.
async function access(ctx: QueryCtx | MutationCtx, me: Me, p: Doc<"pcrs">): Promise<'yes' | 'emergency' | 'restricted' | 'no'> {
  if (isReviewer(me) || p.author_id === me.id || (await onCall(ctx, p.call_id, me.id))) return 'yes';
  if (!has(me, 'member', 'dispatcher')) return has(me, 'privacy') ? 'no' : 'no';
  return (await hasEmergencyAccess(ctx, me, 'pcr', p._id)) ? 'emergency' : 'restricted';
}
async function load(ctx: MutationCtx, me: Me, id: Id<"pcrs">) {
  const p = await ctx.db.get(id);
  if (!p) notFound();
  const a = await access(ctx, me, p!);
  if (a === 'no') forbidden();
  if (a === 'restricted') fail('restricted', 'You were not on this call. Emergency access requires a documented reason.');
  return p!;
}
const step = (p: Doc<"pcrs">, action: Parameters<typeof pcrTransition>[1]) => {
  const t = pcrTransition(p.status as PcrStatus, action);
  if (!t.ok) bad(t.why);
  return (t as { ok: true; to: PcrStatus }).to;
};

export const list = query({
  args: { token: v.string(), scope: v.union(v.literal('mine'), v.literal('review'), v.literal('all')) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (a.scope !== 'mine' && !isReviewer(me)) forbidden();
    const rows = a.scope === 'mine' ? await ctx.db.query("pcrs").withIndex("by_author", (q) => q.eq("author_id", me.id)).order("desc").take(200)
      : a.scope === 'review' ? await ctx.db.query("pcrs").withIndex("by_status", (q) => q.eq("status", 'submitted')).order("desc").take(200)
      : await ctx.db.query("pcrs").order("desc").take(200);
    const pcrs = await Promise.all(rows.map(async (p) => {
      const c = await ctx.db.get(p.call_id), m = await ctx.db.get(p.author_id);
      return { id: p._id, status: p.status, updated_at: p.updated_at, submitted_at: p.submitted_at, outcome: p.outcome, call_id: p.call_id, call_number: c?.call_number, nature: c?.nature, call_at: c?.created_at, author_unit: m?.unit_number, author_name: `${m?.first_name} ${m?.last_name}` };
    }));
    // Closed calls this member ran that still have no report at all.
    const missing: { id: Id<"calls">; call_number: string; nature: string; created_at: number }[] = [];
    if (a.scope === 'mine' && has(me, 'member')) {
      const since = Date.now() - 30 * 86_400_000;
      for (const r of await ctx.db.query("call_responders").withIndex("by_member", (q) => q.eq("member_id", me.id).gt("dispatched_at", since)).order("desc").take(200)) {
        const c = await ctx.db.get(r.call_id);
        if (c?.needs_pcr) missing.push({ id: c._id, call_number: c.call_number, nature: c.nature, created_at: c.created_at });
      }
    }
    return { pcrs, missing };
  },
});

export const create = mutation({
  args: { token: v.string(), call_id: v.id("calls") },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token);
    const c = await ctx.db.get(a.call_id);
    if (!c) notFound();
    if (c!.status === 'cancelled') bad('Cancelled calls do not take a report');
    if (!isReviewer(g.me) && !(await onCall(ctx, a.call_id, g.me.id))) forbidden();
    const now = Date.now();
    const id = await ctx.db.insert("pcrs", { call_id: a.call_id, author_id: g.me.id, status: 'draft', version: 1, data_enc: '', created_at: now, updated_at: now, counted: false });
    await ctx.db.patch(id, { data_enc: await encryptJson(pcrSchema.parse({}), id) });
    if (c!.needs_pcr) await ctx.db.patch(c!._id, { needs_pcr: false });
    await audit(ctx, g.me, 'pcr.create', 'pcr', id, { call_id: a.call_id });
    await issueGrant(ctx, g, 'pcr', id, false);
    return { id };
  },
});

/** Step 1 of reading a report: access check + audit entry + short-lived grant. */
export const open = mutation({
  args: { token: v.string(), id: v.id("pcrs") },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token);
    const p = await ctx.db.get(a.id);
    if (!p) notFound();
    const acc = await access(ctx, g.me, p!);
    if (acc === 'no') forbidden();
    if (acc === 'restricted') fail('restricted', 'You were not on this call. Emergency access requires a documented reason.');
    await issueGrant(ctx, g, 'pcr', a.id, acc === 'emergency');
    return null;
  },
});
export const get = query({
  args: { token: v.string(), id: v.id("pcrs") },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token);
    const p = await ctx.db.get(a.id);
    if (!p) notFound();
    await requireGrant(ctx, g, 'pcr', a.id);
    const c = await ctx.db.get(p!.call_id), author = await ctx.db.get(p!.author_id);
    const addenda = await ctx.db.query("pcr_addenda").withIndex("by_pcr", (q) => q.eq("pcr_id", a.id)).take(100);
    const reviewer = isReviewer(g.me);
    return {
      id: p!._id, call_id: p!.call_id, call_number: c?.call_number, nature: c?.nature, call_at: c?.created_at, status: p!.status, version: p!.version,
      author_id: p!.author_id, author_unit: author?.unit_number, updated_at: p!.updated_at, submitted_at: p!.submitted_at, reviewed_at: p!.reviewed_at,
      review_note: p!.review_note_enc ? await decrypt(p!.review_note_enc, p!._id) : null,
      data: pcrSchema.parse(await decryptJson(p!.data_enc, p!._id)),
      addenda: await Promise.all(addenda.map(async (x) => ({ id: x._id, at: x.at, unit_number: (await ctx.db.get(x.author_id))?.unit_number, text: await decrypt(x.text_enc, x._id) }))),
      canEdit: p!.author_id === g.me.id && (p!.status === 'draft' || p!.status === 'returned'),
      canReview: reviewer && p!.status === 'submitted' && p!.author_id !== g.me.id, canAddendum: p!.status === 'approved' && (reviewer || p!.author_id === g.me.id),
    };
  },
});

export const save = mutation({
  args: { token: v.string(), id: v.id("pcrs"), version: v.number(), data: v.any() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const p = await load(ctx, me, a.id);
    if (p.author_id !== me.id) forbidden();
    step(p, 'save');
    // Optimistic lock: a stale tab can never silently overwrite newer charting.
    if (p.version !== a.version) fail('conflict', 'This report was changed elsewhere. Reload it before saving again.');
    const data = parse(a.data);
    const hospital = data.disposition.hospital_id ? ctx.db.normalizeId("hospitals", data.disposition.hospital_id) : null;
    await ctx.db.patch(p._id, {
      data_enc: await encryptJson(data, p._id), version: p.version + 1, updated_at: Date.now(), outcome: data.disposition.outcome || undefined,
      hospital_id: hospital ?? undefined, impression: data.assessment.impression || undefined, age_group: ageGroup(data, Date.now()),
    });
    await audit(ctx, me, 'pcr.save', 'pcr', p._id, { version: p.version + 1 });
    return { version: p.version + 1 };
  },
});

export const submit = mutation({
  args: { token: v.string(), id: v.id("pcrs") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const p = await load(ctx, me, a.id);
    if (p.author_id !== me.id) forbidden();
    const to = step(p, 'submit');
    const missing = problems(pcrSchema.parse(await decryptJson(p.data_enc, p._id)));
    if (missing.length) fail('incomplete', `Still needed before submitting: ${missing.join('; ')}`);
    await ctx.db.patch(p._id, { status: to, submitted_at: Date.now(), updated_at: Date.now() });
    await audit(ctx, me, 'pcr.submit', 'pcr', p._id);
    return null;
  },
});

export const review = mutation({
  args: { token: v.string(), id: v.id("pcrs"), decision: v.union(v.literal('approve'), v.literal('return')), note: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    const p = await load(ctx, me, a.id);
    const to = step(p, a.decision);
    if (p.author_id === me.id) bad('You cannot review your own report');
    const note = (a.note ?? '').trim().slice(0, 2000);
    if (a.decision === 'return' && !note) bad('Say what needs to be corrected');
    await ctx.db.patch(p._id, { status: to, reviewed_by: me.id, reviewed_at: Date.now(), updated_at: Date.now(), review_note_enc: note ? await encrypt(note, p._id) : undefined, counted: to === 'approved' });
    if (to === 'approved') { // the report is now final, so it enters the (de-identified) statistics exactly once
      const c = (await ctx.db.get(p.call_id))!;
      await bumpDay(ctx, c.day, (d) => ({ pcr_outcome: inc(d.pcr_outcome, p.outcome ?? 'Not recorded'), pcr_impression: inc(d.pcr_impression, p.impression ?? 'Not recorded'), pcr_age: inc(d.pcr_age, p.age_group ?? 'Not recorded') }));
      await bumpMember(ctx, p.author_id, c.created_at, (m) => ({ pcrs: m.pcrs + 1 }));
    }
    await audit(ctx, me, `pcr.${a.decision}`, 'pcr', p._id);
    return null;
  },
});

// Approved reports are locked; corrections are appended, never edited in.
export const addAddendum = mutation({
  args: { token: v.string(), id: v.id("pcrs"), text: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const p = await load(ctx, me, a.id);
    step(p, 'addendum');
    if (!isReviewer(me) && p.author_id !== me.id) forbidden();
    const text = a.text.trim();
    if (!text || text.length > 5000) bad('Write the addendum (up to 5000 characters)');
    const id = await ctx.db.insert("pcr_addenda", { pcr_id: p._id, author_id: me.id, at: Date.now(), text_enc: '' });
    await ctx.db.patch(id, { text_enc: await encrypt(text, id) });
    await audit(ctx, me, 'pcr.addendum', 'pcr', p._id);
    return null;
  },
});

export const printed = mutation({
  args: { token: v.string(), id: v.id("pcrs") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const p = await load(ctx, me, a.id);
    await audit(ctx, me, 'pcr.print', 'pcr', p._id);
    return null;
  },
});

export const remove = mutation({
  args: { token: v.string(), id: v.id("pcrs") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const p = await load(ctx, me, a.id);
    step(p, 'delete');
    if (p.author_id !== me.id && !has(me, 'admin')) bad('Only your own drafts can be deleted');
    await ctx.db.delete(p._id);
    const c = await ctx.db.get(p.call_id);
    const others = await ctx.db.query("pcrs").withIndex("by_call", (q) => q.eq("call_id", p.call_id)).take(1);
    if (c && c.status === 'closed' && !others.length && !['No patient found', 'Cancelled en route', 'False alarm'].includes(c.disposition ?? '')) await ctx.db.patch(c._id, { needs_pcr: true });
    await audit(ctx, me, 'pcr.delete', 'pcr', p._id, { call_id: p.call_id });
    return null;
  },
});
