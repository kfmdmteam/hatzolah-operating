// HIPAA administrative functions: emergency access, accounting of disclosures, incident log, workforce and access reviews, audit trail.
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { DISCLOSURE_PURPOSES, POLICY_VERSION, PRIVILEGED_ROLES } from "../shared";
import { audit, bad, forbidden, guard, has, notFound } from "./lib/access";
import { decrypt, decryptJson, encrypt, encryptJson } from "./lib/crypto";
import { DAY, EMERGENCY_ACCESS, MAX_MEMBERS, MIN } from "./lib/limits";

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

// ---- Emergency ("break-glass") access: granted at once, always reviewed afterwards by someone else.
export const requestEmergency = mutation({
  args: { token: v.string(), entity: v.union(v.literal('call'), v.literal('pcr')), entity_id: v.string(), reason: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['member', 'dispatcher'] });
    const reason = a.reason.trim();
    if (reason.length < 15 || reason.length > 500) bad('Explain why you need this record (at least a sentence)');
    const id = a.entity === 'call' ? ctx.db.normalizeId("calls", a.entity_id) : ctx.db.normalizeId("pcrs", a.entity_id);
    if (!id || !(await ctx.db.get(id))) notFound();
    const recent = await ctx.db.query("emergency_access").withIndex("by_at", (q) => q.gt("at", Date.now() - 10 * MIN)).take(200);
    if (recent.filter((r) => r.member_id === me.id).length >= 5) bad('Too many emergency access requests. Contact the privacy officer.');
    await ctx.db.insert("emergency_access", { at: Date.now(), member_id: me.id, entity: a.entity, entity_id: id!, reason, expires_at: Date.now() + EMERGENCY_ACCESS });
    await audit(ctx, me, 'emergency.access', a.entity, id!, { reason });
    return { minutes: EMERGENCY_ACCESS / MIN };
  },
});
export const emergencyList = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const rows = await ctx.db.query("emergency_access").withIndex("by_at").order("desc").take(200);
    const out = await Promise.all(rows.map(async (e) => {
      const m = await ctx.db.get(e.member_id), r = e.reviewed_by ? await ctx.db.get(e.reviewed_by) : null;
      const pcrId = e.entity === 'pcr' ? ctx.db.normalizeId("pcrs", e.entity_id) : null;
      const callId = e.entity === 'call' ? ctx.db.normalizeId("calls", e.entity_id) : pcrId ? (await ctx.db.get(pcrId))?.call_id : null;
      return {
        id: e._id, at: e.at, entity: e.entity, reason: e.reason, reviewed_at: e.reviewed_at, review_note: e.review_note, unit_number: m?.unit_number,
        name: `${m?.first_name} ${m?.last_name}`, reviewer: r?.unit_number, call_number: callId ? (await ctx.db.get(callId))?.call_number : undefined,
      };
    }));
    return { rows: out.sort((x, y) => Number(!!x.reviewed_at) - Number(!!y.reviewed_at) || y.at - x.at) };
  },
});
export const reviewEmergency = mutation({
  args: { token: v.string(), id: v.id("emergency_access"), note: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const e = await ctx.db.get(a.id);
    const note = a.note.trim().slice(0, 1000);
    if (!note) bad('Record your finding');
    if (!e || e.reviewed_at) bad('Already reviewed');
    if (e!.member_id === me.id) bad('This is your own access - someone else must review it');
    await ctx.db.patch(a.id, { reviewed_by: me.id, reviewed_at: Date.now(), review_note: note });
    await audit(ctx, me, 'emergency.reviewed', 'emergency_access', a.id);
    return null;
  },
});

// ---- Accounting of disclosures. Entries are permanent: no function edits or deletes them.
export const addDisclosure = mutation({
  args: { token: v.string(), pcr_id: v.id("pcrs"), disclosed_on: v.string(), purpose: v.string(), recipient: v.string(), recipient_address: v.optional(v.string()), description: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'privacy', 'supervisor'] });
    if (!(await ctx.db.get(a.pcr_id))) notFound();
    const recipient = a.recipient.trim(), description = a.description.trim(), recipient_address = (a.recipient_address ?? '').trim();
    if (!isDate(a.disclosed_on) || !(DISCLOSURE_PURPOSES as readonly string[]).includes(a.purpose)) bad('Give the date and purpose of the disclosure');
    if (recipient.length < 2 || recipient.length > 200 || description.length < 2 || description.length > 1000 || recipient_address.length > 300) bad('Say who received the record and what was released');
    const id = await ctx.db.insert("disclosures", { pcr_id: a.pcr_id, recorded_at: Date.now(), recorded_by: me.id, disclosed_on: a.disclosed_on, purpose: a.purpose, details_enc: '' });
    await ctx.db.patch(id, { details_enc: await encryptJson({ recipient, recipient_address, description }, id) });
    await audit(ctx, me, 'disclosure.recorded', 'pcr', a.pcr_id, { purpose: a.purpose });
    return null;
  },
});
export const disclosures = query({
  args: { token: v.string(), pcr_id: v.optional(v.id("pcrs")) },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy', 'supervisor'] });
    const rows = a.pcr_id ? await ctx.db.query("disclosures").withIndex("by_pcr", (q) => q.eq("pcr_id", a.pcr_id!)).take(200)
      : await ctx.db.query("disclosures").withIndex("by_recorded").order("desc").take(500);
    return {
      rows: await Promise.all(rows.map(async (d) => {
        const p = await ctx.db.get(d.pcr_id), c = p ? await ctx.db.get(p.call_id) : null;
        return { id: d._id, pcr_id: d.pcr_id, recorded_at: d.recorded_at, disclosed_on: d.disclosed_on, purpose: d.purpose, recorded_by: (await ctx.db.get(d.recorded_by))?.unit_number,
          call_number: c?.call_number, ...(await decryptJson<{ recipient: string; recipient_address: string; description: string }>(d.details_enc, d._id)) };
      })),
    };
  },
});

// ---- Security incidents. Anyone can (and must) report; the privacy officer manages them.
export const reportIncident = mutation({
  args: { token: v.string(), title: v.string(), details: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const title = a.title.trim(), details = a.details.trim();
    if (title.length < 3 || title.length > 160 || details.length < 10 || details.length > 5000) bad('Describe what happened');
    const id = await ctx.db.insert("incidents", { opened_at: Date.now(), reported_by: me.id, severity: 'low', status: 'open', title, details_enc: '' });
    await ctx.db.patch(id, { details_enc: await encrypt(details, id) });
    await audit(ctx, me, 'incident.reported', 'incident', id);
    return { id };
  },
});
export const incidents = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const rows = await ctx.db.query("incidents").withIndex("by_opened").order("desc").take(300);
    const out = await Promise.all(rows.map(async (i) => ({
      id: i._id, opened_at: i.opened_at, severity: i.severity, status: i.status, breach: i.breach ?? null, title: i.title, closed_at: i.closed_at,
      reporter: (await ctx.db.get(i.reported_by))?.unit_number, details: await decrypt(i.details_enc, i._id), resolution: i.resolution_enc ? await decrypt(i.resolution_enc, i._id) : '',
    })));
    return { rows: out.sort((x, y) => Number(x.status === 'closed') - Number(y.status === 'closed')) };
  },
});
export const updateIncident = mutation({
  args: {
    token: v.string(), id: v.id("incidents"), status: v.union(v.literal('open'), v.literal('investigating'), v.literal('closed')),
    severity: v.union(v.literal('low'), v.literal('medium'), v.literal('high')), breach: v.union(v.boolean(), v.null()), resolution: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const i = await ctx.db.get(a.id);
    if (!i) notFound();
    const resolution = (a.resolution ?? '').trim().slice(0, 5000);
    if (a.status === 'closed' && (a.breach === null || !resolution)) bad('Closing needs a breach determination and a written resolution');
    await ctx.db.patch(a.id, {
      status: a.status, severity: a.severity, breach: a.breach ?? undefined, resolution_enc: resolution ? await encrypt(resolution, a.id) : undefined,
      closed_at: a.status === 'closed' ? i!.closed_at ?? Date.now() : undefined, closed_by: a.status === 'closed' ? me.id : undefined,
    });
    await audit(ctx, me, 'incident.updated', 'incident', a.id, { status: a.status, severity: a.severity, breach: a.breach });
    return null;
  },
});

// ---- Workforce safeguards: training, agreement, two-step, dormant accounts
export const workforce = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy', 'board'] });
    const now = Date.now();
    const rows = (await ctx.db.query("members").take(MAX_MEMBERS)).filter((m) => m.active);
    return {
      policyVersion: POLICY_VERSION,
      rows: rows.map((m) => ({
        id: m._id, unit_number: m.unit_number, name: `${m.first_name} ${m.last_name}`, roles: m.roles, totp_enabled: m.totp_enabled, hipaa_training_on: m.hipaa_training_on,
        policy_ack_at: m.policy_ack_at, policy_ack_version: m.policy_ack_version, last_login_at: m.last_login_at,
        issues: [
          (!m.hipaa_training_on || Date.parse(m.hipaa_training_on) < now - 365 * DAY) && 'HIPAA training missing or over 12 months old',
          m.policy_ack_version < POLICY_VERSION && 'Confidentiality agreement not signed',
          !m.totp_enabled && m.roles.some((r) => PRIVILEGED_ROLES.includes(r)) && 'Privileged role without two-step verification',
          !m.last_login_at ? 'Has never signed in' : m.last_login_at < now - 90 * DAY && 'No sign-in for 90 days - consider deactivating',
        ].filter(Boolean),
      })).sort((x, y) => x.unit_number.localeCompare(y.unit_number, undefined, { numeric: true })),
    };
  },
});

const SCAN = 12_000; // audit entries examined per report; the report says so if the period held more
export const accessReport = query({
  args: { token: v.string(), days: v.number() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const days = Math.min(90, Math.max(1, Math.floor(a.days)));
    const log = await ctx.db.query("audit_log").withIndex("by_at", (q) => q.gt("at", Date.now() - days * DAY)).order("desc").take(SCAN);
    const by = new Map<string, any>();
    for (const e of log) {
      if (!e.unit_number) continue;
      const r = by.get(e.unit_number) ?? { unit_number: e.unit_number, pcr_views: 0, seen: new Set<string>(), call_views: 0, emergency: 0, exports: 0, failed_logins: 0, last_activity: e.at };
      if (e.action.startsWith('pcr.view')) { r.pcr_views++; r.seen.add(e.entity_id ?? ''); }
      if (e.action.startsWith('call.view')) r.call_views++;
      if (e.action.endsWith('.emergency') || e.action === 'emergency.access') r.emergency++;
      if (e.action === 'report.export' || e.action === 'pcr.print') r.exports++;
      if (e.action === 'login.failed') r.failed_logins++;
      by.set(e.unit_number, r);
    }
    return {
      days, truncated: log.length >= SCAN,
      rows: [...by.values()].map(({ seen, ...r }) => ({ ...r, pcrs_seen: seen.size })).sort((x, y) => y.pcr_views + y.call_views - (x.pcr_views + x.call_views)),
    };
  },
});

export const auditLog = query({
  args: { token: v.string(), before: v.optional(v.number()), unit: v.optional(v.string()), action: v.optional(v.string()), entity_id: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const before = a.before ?? Number.MAX_SAFE_INTEGER, unit = a.unit?.trim(), prefix = a.action?.trim();
    const base = a.entity_id ? ctx.db.query("audit_log").withIndex("by_entity", (q) => q.eq("entity_id", a.entity_id!).lt("at", before))
      : unit ? ctx.db.query("audit_log").withIndex("by_unit", (q) => q.eq("unit_number", unit).lt("at", before))
      : ctx.db.query("audit_log").withIndex("by_at", (q) => q.lt("at", before));
    const rows = (await base.order("desc").take(prefix ? 3000 : 200)).filter((e) => (!prefix || e.action.startsWith(prefix)) && (!unit || e.unit_number?.toUpperCase() === unit.toUpperCase())).slice(0, 200);
    return { rows: rows.map((e) => ({ id: e._id, at: e.at, unit_number: e.unit_number, action: e.action, entity: e.entity, entity_id: e.entity_id, detail: e.detail })) };
  },
});

/** Recomputes the newest audit seals from the entries they cover. A mismatch means entries were altered or removed after sealing. */
export const verifyAudit = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'privacy'] });
    const seals = (await ctx.db.query("audit_seals").withIndex("by_at").order("desc").take(6)).reverse();
    const results: { at: number; count: number; ok: boolean }[] = [];
    for (const s of seals) {
      const entries = await ctx.db.query("audit_log").withIndex("by_at", (q) => q.gte("at", s.first_at).lte("at", s.last_at)).take(s.count + 50);
      const body = entries.map((e) => [e._id, e.at, e.member_id ?? '', e.unit_number ?? '', e.action, e.entity ?? '', e.entity_id ?? '', e.detail ?? ''].join('\u001f')).join('\u001e');
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${s.prev}\u001d${body}`)));
      results.push({ at: s.at, count: s.count, ok: Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('') === s.hash });
    }
    const chained = seals.every((s, i) => i === 0 || s.prev === seals[i - 1].hash);
    return { seals: results, intact: chained && results.every((r) => r.ok), sealed_through: seals.length ? seals[seals.length - 1].last_at : null };
  },
});
export { forbidden, has };
