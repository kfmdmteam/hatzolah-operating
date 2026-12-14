// Continuing medical education: requirements per certification level, each member's recertification cycle,
// logged hours with proof and supervisor review, classes with sign-up and attendance, and deadline reminders.
// Only VERIFIED hours count toward a requirement. Nothing here touches patient information.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { CERT_LEVELS, CME_CATEGORIES, CME_DEFAULTS } from "../shared";
import { audit, bad, forbidden, guard, has, notFound, orgParts, type Me } from "./lib/access";
import { DAY, MAX_MEMBERS } from "./lib/limits";

const MAX_PROOF_BYTES = 10 * 1024 * 1024;
const REMIND_AT_DAYS = [90, 60, 30, 14, 7, 1];
const isDate = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
const txt = (s: string | undefined, max: number, label: string, required = false) => {
  const x = (s ?? '').trim();
  if (x.length > max || (required && !x)) bad(required && !x ? `${label} is required` : `${label} is too long`);
  return x;
};
const manages = (me: Me) => has(me, 'admin', 'supervisor');
const oversees = (me: Me) => has(me, 'admin', 'supervisor', 'board');
const todayStr = () => orgParts(Date.now()).day;
/** Calendar-month arithmetic on YYYY-MM-DD (the day is clamped to the target month's length). */
export function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

type Req = { cert_level: string; cycle_months: number; total_hours: number; categories: { k: string; n: number }[]; custom: boolean };
async function requirements(ctx: QueryCtx | MutationCtx): Promise<Req[]> {
  const rows = await ctx.db.query("cme_requirements").take(50);
  return CERT_LEVELS.map((level) => {
    const r = rows.find((x) => x.cert_level === level), d = CME_DEFAULTS[level];
    return r ? { cert_level: level, cycle_months: r.cycle_months, total_hours: r.total_hours, categories: r.categories, custom: true }
      : { cert_level: level, cycle_months: d?.cycle_months ?? 24, total_hours: d?.total_hours ?? 0, categories: [], custom: false };
  });
}

/**
 * A member's standing in the current cycle. The cycle ends when the certification expires and starts one cycle
 * length before that; with no expiry date on file it is the most recent cycle length ending today.
 */
function progress(m: Doc<"members">, req: Req, records: Doc<"cme_records">[], today: string) {
  const end = m.cert_expires ?? null, start = addMonths(end ?? today, -req.cycle_months);
  const inCycle = records.filter((r) => r.completed_on > start && r.completed_on <= (end ?? today) && !r.rejected_by);
  const sum = (rows: Doc<"cme_records">[]) => Math.round(rows.reduce((x, r) => x + r.hours, 0) * 100) / 100;
  const verifiedRows = inCycle.filter((r) => r.verified_by);
  const verified = sum(verifiedRows), pending = sum(inCycle.filter((r) => !r.verified_by));
  const categories = req.categories.map((c) => ({ k: c.k, required: c.n, verified: sum(verifiedRows.filter((r) => r.category === c.k)) }));
  const short = categories.filter((c) => c.verified < c.required).length;
  const remaining = Math.max(0, Math.round((req.total_hours - verified) * 100) / 100);
  const days_left = end ? Math.round((Date.parse(end) - Date.parse(today)) / DAY) : null;
  const status = !req.total_hours && !req.categories.length ? 'none'
    : !remaining && !short ? 'complete'
    : days_left !== null && days_left < 0 ? 'overdue'
    : days_left !== null && days_left <= 90 ? 'due_soon' : 'in_progress';
  return { cycle_start: start, cycle_end: end, days_left, required: req.total_hours, verified, pending, remaining, categories, status };
}
const memberRecords = (ctx: QueryCtx | MutationCtx, id: Id<"members">) => ctx.db.query("cme_records").withIndex("by_member", (q) => q.eq("member_id", id)).order("desc").take(1000);

// ---- What one member sees: standing, and every entry with its review state and proof.
export const mine = query({
  args: { token: v.string(), member_id: v.optional(v.id("members")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const who = a.member_id && a.member_id !== me.id ? (oversees(me) ? a.member_id : forbidden()) : me.id;
    const m = await ctx.db.get(who);
    if (!m) notFound();
    const reqs = await requirements(ctx), req = reqs.find((r) => r.cert_level === m!.cert_level) ?? reqs[reqs.length - 1];
    const rows = await memberRecords(ctx, who);
    const units = new Map<string, string>();
    const unit = async (id?: Id<"members">) => { if (!id) return null; if (!units.has(id)) units.set(id, (await ctx.db.get(id))?.unit_number ?? '?'); return units.get(id)!; };
    const std = progress(m!, req, rows, todayStr());
    return {
      member: { id: m!._id, unit_number: m!.unit_number, name: `${m!.first_name} ${m!.last_name}`, cert_level: m!.cert_level, cert_expires: m!.cert_expires ?? null },
      standing: std,
      records: await Promise.all(rows.slice(0, 300).map(async (r) => ({
        id: r._id, completed_on: r.completed_on, topic: r.topic, category: r.category, hours: r.hours, provider: r.provider, from_class: !!r.class_id,
        state: r.verified_by ? 'verified' as const : r.rejected_by ? 'rejected' as const : 'pending' as const,
        reviewer: await unit(r.verified_by ?? r.rejected_by), review_note: r.review_note ?? '',
        in_cycle: r.completed_on > std.cycle_start && r.completed_on <= (std.cycle_end ?? todayStr()),
        proof_url: r.proof ? await ctx.storage.getUrl(r.proof) : null,
      }))),
    };
  },
});

// ---- Oversight: every responding member's standing, plus the review queue.
export const roster = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (!oversees(me)) forbidden();
    const reqs = await requirements(ctx), today = todayStr();
    const members = (await ctx.db.query("members").take(MAX_MEMBERS)).filter((m) => m.active && m.roles.includes('member'));
    const rows = [], queue = [];
    for (const m of members) {
      const recs = await memberRecords(ctx, m._id);
      rows.push({ id: m._id, unit_number: m.unit_number, name: `${m.first_name} ${m.last_name}`, cert_level: m.cert_level, ...progress(m, reqs.find((r) => r.cert_level === m.cert_level)!, recs, today) });
      for (const r of recs) if (!r.verified_by && !r.rejected_by)
        queue.push({ id: r._id, member_id: m._id, unit_number: m.unit_number, name: `${m.first_name} ${m.last_name}`, completed_on: r.completed_on, topic: r.topic, category: r.category, hours: r.hours, provider: r.provider, proof_url: r.proof ? await ctx.storage.getUrl(r.proof) : null });
    }
    rows.sort((x, y) => x.unit_number.localeCompare(y.unit_number, undefined, { numeric: true }));
    queue.sort((x, y) => x.completed_on.localeCompare(y.completed_on));
    return { members: rows, queue: queue.slice(0, 200), requirements: reqs, can_manage: manages(me) };
  },
});

// ---- Logging hours
export const uploadUrl = mutation({
  args: { token: v.string() },
  handler: async (ctx, a) => { await guard(ctx, a.token); return await ctx.storage.generateUploadUrl(); },
});

export const addRecord = mutation({
  args: { token: v.string(), member_id: v.optional(v.id("members")), completed_on: v.string(), topic: v.string(), category: v.string(), hours: v.number(), provider: v.optional(v.string()), proof: v.optional(v.id("_storage")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const who = a.member_id ?? me.id;
    if (who !== me.id && !manages(me)) forbidden();
    if (!(await ctx.db.get(who))) bad('Member not found');
    if (!isDate(a.completed_on) || a.completed_on > orgParts(Date.now() + DAY).day) bad('Check the completion date');
    if (!(CME_CATEGORIES as readonly string[]).includes(a.category) || !(a.hours > 0 && a.hours <= 100)) bad('Check the category and hours');
    if (a.proof) {
      const file = await ctx.db.system.get(a.proof);
      const ok = file && file.size <= MAX_PROOF_BYTES && /^(image\/(png|jpeg|webp|heic|heif)|application\/pdf)$/.test(file.contentType ?? '');
      if (!ok) { if (file) await ctx.storage.delete(a.proof); bad('The certificate must be a PDF or a photo, 10 MB at most'); }
    }
    const id = await ctx.db.insert("cme_records", {
      member_id: who, completed_on: a.completed_on, topic: txt(a.topic, 200, 'Topic', true), category: a.category, hours: Math.round(a.hours * 100) / 100,
      provider: txt(a.provider, 120, 'Provider'), proof: a.proof,
      verified_by: manages(me) && who !== me.id ? me.id : undefined, // a supervisor entering hours for someone else vouches for them
    });
    return { id };
  },
});

export const review = mutation({
  args: { token: v.string(), id: v.id("cme_records"), approve: v.boolean(), note: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    const r = await ctx.db.get(a.id);
    if (!r) notFound();
    if (r!.member_id === me.id) bad('This is your own entry - someone else must review it');
    if (r!.verified_by || r!.rejected_by) bad('Already reviewed');
    const note = txt(a.note, 300, 'Note', !a.approve);
    await ctx.db.patch(a.id, a.approve ? { verified_by: me.id, review_note: note || undefined } : { rejected_by: me.id, review_note: note });
    await audit(ctx, me, a.approve ? 'cme.verified' : 'cme.rejected', 'member', r!.member_id, { hours: r!.hours });
    return null;
  },
});

export const removeRecord = mutation({
  args: { token: v.string(), id: v.id("cme_records") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const r = await ctx.db.get(a.id);
    if (!r) notFound();
    if (!manages(me) && (r!.member_id !== me.id || r!.verified_by)) bad('Verified entries can only be removed by a supervisor');
    if (r!.proof) await ctx.storage.delete(r!.proof);
    await ctx.db.delete(a.id);
    if (r!.verified_by) await audit(ctx, me, 'cme.removed', 'member', r!.member_id, { hours: r!.hours });
    return null;
  },
});

// ---- Requirements
export const setRequirement = mutation({
  args: { token: v.string(), cert_level: v.string(), cycle_months: v.number(), total_hours: v.number(), categories: v.array(v.object({ k: v.string(), n: v.number() })) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    if (!(CERT_LEVELS as readonly string[]).includes(a.cert_level)) bad('Unknown certification level');
    if (!Number.isInteger(a.cycle_months) || a.cycle_months < 6 || a.cycle_months > 60) bad('Cycle length must be 6 to 60 months');
    if (!(a.total_hours >= 0 && a.total_hours <= 500)) bad('Check the total hours');
    const categories = a.categories.filter((c) => c.n > 0);
    if (categories.some((c) => !(CME_CATEGORIES as readonly string[]).includes(c.k) || c.n > 500) || new Set(categories.map((c) => c.k)).size !== categories.length) bad('Check the category hours');
    if (categories.reduce((x, c) => x + c.n, 0) > a.total_hours) bad('Category hours add up to more than the total');
    const row = { cert_level: a.cert_level, cycle_months: a.cycle_months, total_hours: a.total_hours, categories };
    const old = await ctx.db.query("cme_requirements").withIndex("by_level", (q) => q.eq("cert_level", a.cert_level)).unique();
    if (old) await ctx.db.replace(old._id, row); else await ctx.db.insert("cme_requirements", row);
    await audit(ctx, me, 'cme.requirement_set', undefined, undefined, row);
    return null;
  },
});

// ---- Classes: scheduled by a supervisor, members sign up, attendance credits verified hours.
export const classes = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const rows = await ctx.db.query("cme_classes").withIndex("by_start", (q) => q.gt("starts_at", Date.now() - 120 * DAY)).order("desc").take(200);
    const out = [];
    for (const c of rows) {
      const signups = await ctx.db.query("cme_signups").withIndex("by_class", (q) => q.eq("class_id", c._id)).take(MAX_MEMBERS);
      const people = manages(me) ? await Promise.all(signups.map(async (s) => {
        const m = await ctx.db.get(s.member_id);
        return { member_id: s.member_id, unit_number: m?.unit_number ?? '?', name: m ? `${m.first_name} ${m.last_name}` : '?', attended: s.attended ?? null };
      })) : [];
      out.push({
        id: c._id, starts_at: c.starts_at, topic: c.topic, category: c.category, hours: c.hours, instructor: c.instructor, location: c.location, notes: c.notes,
        capacity: c.capacity ?? null, status: c.status, signed_up: signups.length, mine: signups.some((s) => s.member_id === me.id),
        attended: signups.find((s) => s.member_id === me.id)?.attended ?? null,
        people: people.sort((x, y) => x.unit_number.localeCompare(y.unit_number, undefined, { numeric: true })),
      });
    }
    return { classes: out, can_manage: manages(me) };
  },
});

const classV = { starts_at: v.number(), topic: v.string(), category: v.string(), hours: v.number(), instructor: v.optional(v.string()), location: v.optional(v.string()), notes: v.optional(v.string()), capacity: v.optional(v.number()) };
export const saveClass = mutation({
  args: { token: v.string(), id: v.optional(v.id("cme_classes")), ...classV },
  handler: async (ctx, { token, id, ...a }) => {
    const { me } = await guard(ctx, token, { roles: ['admin', 'supervisor'] });
    if (!(CME_CATEGORIES as readonly string[]).includes(a.category) || !(a.hours > 0 && a.hours <= 100)) bad('Check the category and hours');
    if (!Number.isFinite(a.starts_at) || a.starts_at < Date.now() - 366 * DAY || a.starts_at > Date.now() + 730 * DAY) bad('Check the date and time');
    if (a.capacity !== undefined && !(Number.isInteger(a.capacity) && a.capacity > 0 && a.capacity <= MAX_MEMBERS)) bad('Check the number of seats');
    const row = { starts_at: a.starts_at, topic: txt(a.topic, 200, 'Topic', true), category: a.category, hours: Math.round(a.hours * 100) / 100,
      instructor: txt(a.instructor, 120, 'Instructor'), location: txt(a.location, 200, 'Location'), notes: txt(a.notes, 1000, 'Notes'), capacity: a.capacity };
    if (id) {
      const old = await ctx.db.get(id);
      if (!old) notFound();
      if (old!.status !== 'scheduled') bad('This class is closed and can no longer be changed');
      await ctx.db.patch(id, row);
      return { id };
    }
    const fresh = await ctx.db.insert("cme_classes", { ...row, status: 'scheduled', created_by: me.id });
    await audit(ctx, me, 'cme.class_created', undefined, fresh, { topic: row.topic, hours: row.hours });
    return { id: fresh };
  },
});

export const signUp = mutation({
  args: { token: v.string(), class_id: v.id("cme_classes"), on: v.boolean(), member_id: v.optional(v.id("members")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const who = a.member_id ?? me.id;
    if (who !== me.id && !manages(me)) forbidden();
    const c = await ctx.db.get(a.class_id);
    if (!c) notFound();
    if (c!.status !== 'scheduled') bad('This class is closed');
    const signups = await ctx.db.query("cme_signups").withIndex("by_class", (q) => q.eq("class_id", a.class_id)).take(MAX_MEMBERS);
    const existing = signups.find((s) => s.member_id === who);
    if (!a.on) { if (existing) await ctx.db.delete(existing._id); return null; }
    if (existing) return null;
    if (!(await ctx.db.get(who))?.active) bad('Member not found');
    if (c!.capacity && signups.length >= c!.capacity && !manages(me)) bad('This class is full');
    await ctx.db.insert("cme_signups", { class_id: a.class_id, member_id: who, at: Date.now() });
    return null;
  },
});

/** Close a class. Everyone marked present gets a verified record for the class hours; nobody else does. */
export const completeClass = mutation({
  args: { token: v.string(), class_id: v.id("cme_classes"), attended: v.array(v.id("members")) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    const c = await ctx.db.get(a.class_id);
    if (!c) notFound();
    if (c!.status !== 'scheduled') bad('This class is already closed');
    if (c!.starts_at > Date.now() + DAY) bad('This class has not taken place yet');
    const present = new Set(a.attended.slice(0, MAX_MEMBERS) as string[]);
    const signups = await ctx.db.query("cme_signups").withIndex("by_class", (q) => q.eq("class_id", a.class_id)).take(MAX_MEMBERS);
    for (const s of signups) await ctx.db.patch(s._id, { attended: present.has(s.member_id) });
    const listed = new Set(signups.map((s) => s.member_id as string));
    const day = orgParts(c!.starts_at).day;
    for (const id of present) {
      const member_id = id as Id<"members">;
      if (!(await ctx.db.get(member_id))) bad('Member not found');
      if (!listed.has(id)) await ctx.db.insert("cme_signups", { class_id: a.class_id, member_id, at: Date.now(), attended: true }); // walk-in
      await ctx.db.insert("cme_records", { member_id, completed_on: day, topic: c!.topic, category: c!.category, hours: c!.hours, provider: c!.instructor, class_id: a.class_id, verified_by: me.id });
    }
    await ctx.db.patch(a.class_id, { status: 'completed' });
    await audit(ctx, me, 'cme.class_completed', undefined, a.class_id, { attended: present.size, hours: c!.hours });
    return { credited: present.size };
  },
});

export const cancelClass = mutation({
  args: { token: v.string(), class_id: v.id("cme_classes") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    const c = await ctx.db.get(a.class_id);
    if (!c) notFound();
    if (c!.status !== 'scheduled') bad('This class is already closed');
    await ctx.db.patch(a.class_id, { status: 'cancelled' });
    await audit(ctx, me, 'cme.class_cancelled', undefined, a.class_id, { topic: c!.topic });
    return null;
  },
});

/** Daily: a phone reminder to members who are short of hours at fixed points before their certification expires. */
export const remind = internalMutation({
  args: {},
  handler: async (ctx) => {
    const reqs = await requirements(ctx), today = todayStr();
    let sent = 0;
    for (const m of (await ctx.db.query("members").take(MAX_MEMBERS)).filter((x) => x.active && x.roles.includes('member') && x.cert_expires)) {
      const p = progress(m, reqs.find((r) => r.cert_level === m.cert_level)!, await memberRecords(ctx, m._id), today);
      if (p.status === 'complete' || p.status === 'none' || p.days_left === null || !REMIND_AT_DAYS.includes(p.days_left)) continue;
      await ctx.scheduler.runAfter(0, internal.pushNode.deliver, {
        audience: 'member', member_id: m._id, attempt: 0,
        alert: { title: `CME: ${p.remaining} hours to go`, body: `Your certification expires in ${p.days_left} day${p.days_left === 1 ? '' : 's'}. Log your hours or sign up for a class.`, url: '/training', tag: 'cme-reminder' },
      });
      sent++;
    }
    return { sent };
  },
});
