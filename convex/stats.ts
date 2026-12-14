// Reports read only the pre-aggregated, de-identified roll-ups. Nothing here decrypts patient data,
// and the cost of a report depends on the number of days asked for, never on the number of calls.
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { audit, bad, guard } from "./lib/access";
import { DAY, HIST_DURATION, HIST_RESPONSE, MAX_EXPORT_ROWS, MAX_MEMBERS } from "./lib/limits";
import { histMerge, histPercentile } from "./lib/rollup";

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
function range(from: string, to: string) {
  if (!isDate(from) || !isDate(to) || from > to) bad('Choose a valid date range');
  if (Date.parse(to) - Date.parse(from) > 400 * DAY) bad('Choose a range of 400 days or less');
}
type KV = { k: string; n: number }[];
const merge = (lists: KV[], limit = 40) => {
  const m = new Map<string, number>();
  for (const l of lists) for (const e of l) m.set(e.k, (m.get(e.k) ?? 0) + e.n);
  return [...m].filter(([, n]) => n > 0).map(([label, n]) => ({ label, n })).sort((x, y) => y.n - x.n || x.label.localeCompare(y.label)).slice(0, limit);
};
const secs = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));

export const summary = query({
  args: { token: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'board'] });
    range(a.from, a.to);
    const days = await ctx.db.query("stats_daily").withIndex("by_day", (q) => q.gte("day", a.from).lte("day", a.to)).take(401);
    const sum = (k: 'calls' | 'cancelled' | 'transported' | 'als' | 'alarms') => days.reduce((x, d) => x + d[k], 0);
    const scene = days.reduce((h, d) => histMerge(h, d.scene_hist), [] as number[]), roll = days.reduce((h, d) => histMerge(h, d.roll_hist), [] as number[]);
    const total = days.reduce((h, d) => histMerge(h, d.total_hist), [] as number[]);
    const dow = Array(7).fill(0), hour = Array(24).fill(0);
    for (const d of days) { dow[new Date(`${d.day}T12:00:00Z`).getUTCDay()] += d.calls; d.by_hour.forEach((n, h) => (hour[h] += n)); }
    return {
      from: a.from, to: a.to,
      totals: { calls: sum('calls'), cancelled: sum('cancelled'), transported: sum('transported'), als: sum('als'), alarms: sum('alarms') },
      times: {
        roll_median: secs(histPercentile(roll, 0.5, HIST_RESPONSE)), roll_p90: secs(histPercentile(roll, 0.9, HIST_RESPONSE)),
        scene_median: secs(histPercentile(scene, 0.5, HIST_RESPONSE)), scene_p90: secs(histPercentile(scene, 0.9, HIST_RESPONSE)),
        total_median: secs(histPercentile(total, 0.5, HIST_DURATION)), measured: scene.reduce((x, y) => x + y, 0), resolution: HIST_RESPONSE.bucket / 1000,
      },
      byNature: merge(days.map((d) => d.by_nature)), byZone: merge(days.map((d) => d.by_zone)), byPriority: merge(days.map((d) => d.by_priority)),
      byDisposition: merge(days.map((d) => d.by_disposition)), hospitals: merge(days.map((d) => d.by_hospital)),
      byHour: hour.map((n, label) => ({ label, n })), byDow: dow.map((n, label) => ({ label, n })),
      daily: days.map((d) => ({ label: d.day, n: d.calls })),
      outcomes: merge(days.map((d) => d.pcr_outcome), 12), impressions: merge(days.map((d) => d.pcr_impression), 12), ages: merge(days.map((d) => d.pcr_age), 12),
    };
  },
});

/** Per-member activity, by calendar month (months are the roll-up granularity). */
export const members = query({
  args: { token: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'board'] });
    range(a.from, a.to);
    const rows = await ctx.db.query("stats_member").withIndex("by_month", (q) => q.gte("month", a.from.slice(0, 7)).lte("month", a.to.slice(0, 7))).take(20_000);
    const people = (await ctx.db.query("members").take(MAX_MEMBERS)).filter((m) => m.active);
    return {
      months: [a.from.slice(0, 7), a.to.slice(0, 7)],
      members: people.map((m) => {
        const mine = rows.filter((r) => r.member_id === m._id);
        const hist = mine.reduce((h, r) => histMerge(h, r.scene_hist), [] as number[]);
        return {
          id: m._id, unit_number: m.unit_number, name: `${m.first_name} ${m.last_name}`, cert_level: m.cert_level, calls: mine.reduce((x, r) => x + r.calls, 0),
          arrived: mine.reduce((x, r) => x + r.arrived, 0), pcrs: mine.reduce((x, r) => x + r.pcrs, 0), scene_median: secs(histPercentile(hist, 0.5, HIST_RESPONSE)),
          last_call: mine.reduce((x, r) => Math.max(x, r.last_call), 0) || null,
        };
      }).sort((x, y) => y.calls - x.calls || x.unit_number.localeCompare(y.unit_number, undefined, { numeric: true })),
    };
  },
});

export const compliance = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'board', 'privacy'] });
    const now = Date.now(), soon = new Date(now + 60 * DAY).toISOString().slice(0, 10);
    const needs = await ctx.db.query("calls").withIndex("by_needs_pcr", (q) => q.eq("needs_pcr", true).gt("created_at", now - 90 * DAY)).order("desc").take(200);
    const review = await ctx.db.query("pcrs").withIndex("by_status", (q) => q.eq("status", 'submitted')).take(500);
    const stale = [
      ...await ctx.db.query("pcrs").withIndex("by_status", (q) => q.eq("status", 'draft').lt("updated_at", now - DAY)).take(100),
      ...await ctx.db.query("pcrs").withIndex("by_status", (q) => q.eq("status", 'returned').lt("updated_at", now - DAY)).take(100),
    ];
    const people = (await ctx.db.query("members").take(MAX_MEMBERS)).filter((m) => m.active);
    const name = new Map(people.map((m) => [m._id as string, m]));
    const creds = await ctx.db.query("credentials").withIndex("by_expiry", (q) => q.gt("expires_on", '').lt("expires_on", soon)).take(500);
    return {
      missingPcr: await Promise.all(needs.map(async (c) => {
        const rs = await ctx.db.query("call_responders").withIndex("by_call", (q) => q.eq("call_id", c._id)).take(40);
        return { id: c._id, call_number: c.call_number, nature: c.nature, created_at: c.created_at, disposition: c.disposition, units: rs.map((r) => name.get(r.member_id)?.unit_number).filter(Boolean).sort().join(', ') };
      })),
      review: { n: review.length, oldest: review.reduce((x, p) => Math.min(x, p.submitted_at ?? x), Infinity) === Infinity ? null : review.reduce((x, p) => Math.min(x, p.submitted_at ?? x), Infinity) },
      staleDrafts: await Promise.all(stale.map(async (p) => ({ id: p._id, call_number: (await ctx.db.get(p.call_id))?.call_number, unit_number: name.get(p.author_id)?.unit_number, status: p.status, updated_at: p.updated_at }))),
      certs: people.filter((m) => (m.cert_expires && m.cert_expires < soon) || (m.cpr_expires && m.cpr_expires < soon))
        .map((m) => ({ id: m._id, unit_number: m.unit_number, name: `${m.first_name} ${m.last_name}`, cert_level: m.cert_level, cert_expires: m.cert_expires, cpr_expires: m.cpr_expires })),
      credentials: creds.filter((c) => name.has(c.member_id)).map((c) => ({ id: c._id, unit_number: name.get(c.member_id)!.unit_number, name: `${name.get(c.member_id)!.first_name} ${name.get(c.member_id)!.last_name}`, kind: c.kind, number: c.number, expires_on: c.expires_on })),
    };
  },
});

/** De-identified call list for spreadsheets. A mutation, so the export itself is audited. */
export const exportCalls = mutation({
  args: { token: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor', 'board'] });
    range(a.from, a.to);
    const calls = await ctx.db.query("calls").withIndex("by_day", (q) => q.gte("day", a.from).lte("day", a.to + '~')).take(MAX_EXPORT_ROWS + 1);
    const gap = (x?: number, y?: number) => (x && y ? Math.round((x - y) / 1000) : null);
    const hosp = new Map<string, string>();
    const rows = [];
    for (const c of calls.slice(0, MAX_EXPORT_ROWS)) {
      if (c.hospital_id && !hosp.has(c.hospital_id)) hosp.set(c.hospital_id, (await ctx.db.get(c.hospital_id))?.name ?? '');
      rows.push({
        call_number: c.call_number, created_at: c.created_at, priority: c.priority, nature: c.nature, zone: c.zone, status: c.status, disposition: c.disposition ?? '',
        hospital: c.hospital_id ? hosp.get(c.hospital_id) : '', seconds_to_enroute: gap(c.enroute_at, c.created_at), seconds_to_on_scene: gap(c.on_scene_at, c.created_at),
        seconds_total: gap(c.closed_at, c.created_at), als_requested: c.als_requested_at ? 'yes' : '', alarms: c.alarms.length,
      });
    }
    await audit(ctx, me, 'report.export', 'call', undefined, { from: a.from, to: a.to, rows: rows.length });
    return { rows, truncated: calls.length > MAX_EXPORT_ROWS };
  },
});
