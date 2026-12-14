// Statistics are counted as things happen, inside the same transaction, into one small document per day.
// Reading a report therefore costs O(days), independent of call volume, and can never time out as data grows.
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { orgParts } from "./access";
import { HIST_DURATION, HIST_RESPONSE, MAX_STAT_KEYS } from "./limits";

type KV = { k: string; n: number }[];
type Daily = Doc<"stats_daily">;

export function inc(list: KV, key: string, by = 1): KV {
  const k = (key || 'Unspecified').slice(0, 80);
  const hit = list.find((e) => e.k === k);
  if (hit) return list.map((e) => (e === hit ? { k, n: Math.max(0, e.n + by) } : e));
  if (by <= 0) return list;
  if (list.length >= MAX_STAT_KEYS - 1 && k !== 'Other') return inc(list, 'Other', by); // the last slot is reserved for Other: nothing is ever dropped
  return [...list, { k, n: by }];
}
export function histAdd(hist: number[], ms: number, spec: { bucket: number; buckets: number }, by = 1): number[] {
  const out = hist.length === spec.buckets ? [...hist] : Array(spec.buckets).fill(0);
  const i = Math.min(spec.buckets - 1, Math.max(0, Math.floor(ms / spec.bucket)));
  out[i] = Math.max(0, out[i] + by);
  return out;
}
/** Percentile from a fixed histogram: upper edge of the bucket containing the p-th value (ms), or null if empty. */
export function histPercentile(hist: number[], p: number, spec: { bucket: number }): number | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let seen = 0;
  const target = Math.ceil(total * p);
  for (let i = 0; i < hist.length; i++) { seen += hist[i]; if (seen >= target) return (i + 1) * spec.bucket; }
  return hist.length * spec.bucket;
}
export const histMerge = (a: number[], b: number[]) => (a.length >= b.length ? a.map((x, i) => x + (b[i] ?? 0)) : b.map((x, i) => x + (a[i] ?? 0)));

const emptyDay = (day: string) => ({
  day, calls: 0, cancelled: 0, transported: 0, als: 0, alarms: 0, by_nature: [], by_zone: [], by_priority: [], by_disposition: [], by_hospital: [],
  by_hour: Array(24).fill(0), scene_hist: Array(HIST_RESPONSE.buckets).fill(0), roll_hist: Array(HIST_RESPONSE.buckets).fill(0),
  total_hist: Array(HIST_DURATION.buckets).fill(0), pcr_outcome: [], pcr_impression: [], pcr_age: [],
});

export async function bumpDay(ctx: MutationCtx, day: string, change: (d: Omit<Daily, "_id" | "_creationTime">) => Partial<Daily>) {
  const cur = await ctx.db.query("stats_daily").withIndex("by_day", (q) => q.eq("day", day)).unique();
  if (cur) await ctx.db.patch(cur._id, change(cur));
  else { const base = emptyDay(day); await ctx.db.insert("stats_daily", { ...base, ...change(base) } as any); }
}

export async function bumpMember(ctx: MutationCtx, member_id: Id<"members">, at: number, change: (m: { calls: number; arrived: number; scene_hist: number[]; pcrs: number; last_call: number }) => object) {
  const month = orgParts(at).month;
  const cur = await ctx.db.query("stats_member").withIndex("by_member_month", (q) => q.eq("member_id", member_id).eq("month", month)).unique();
  if (cur) await ctx.db.patch(cur._id, change(cur));
  else { const base = { calls: 0, arrived: 0, scene_hist: Array(HIST_RESPONSE.buckets).fill(0), pcrs: 0, last_call: 0 }; await ctx.db.insert("stats_member", { member_id, month, ...base, ...change(base) }); }
}
export { HIST_DURATION, HIST_RESPONSE };
