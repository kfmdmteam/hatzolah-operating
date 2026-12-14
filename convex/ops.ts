// Day-to-day operations: dispatch channel, lookups, fleet, stock, certificates. (CME lives in cme.ts.)
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { mutation, query } from "./_generated/server";
import { CREDENTIAL_KINDS, STOCK_REASONS, VEHICLE_LOG_KINDS } from "../shared";
import { audit, bad, forbidden, guard, has, isStaff, notFound, seesCalls } from "./lib/access";
import { decrypt, encrypt } from "./lib/crypto";
import { DAY, MAX_MEMBERS } from "./lib/limits";

const isDate = (s?: string) => !s || /^\d{4}-\d{2}-\d{2}$/.test(s);
const t = (s: string | undefined, max: number, label: string, required = false) => {
  const x = (s ?? '').trim();
  if (x.length > max || (required && !x)) bad(required && !x ? `${label} is required` : `${label} is too long`);
  return x;
};

// ---- Dispatch <-> members channel (encrypted: people will mention addresses and patients)
export const messages = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (!seesCalls(me)) forbidden();
    const rows = (await ctx.db.query("messages").withIndex("by_at", (q) => q.gt("at", Date.now() - 7 * DAY)).order("desc").take(100)).reverse();
    return {
      messages: await Promise.all(rows.map(async (g) => {
        const m = await ctx.db.get(g.author_id);
        return { id: g._id, at: g.at, urgent: g.urgent, unit_number: m?.unit_number, from_dispatch: !!m?.roles.includes('dispatcher'), text: await decrypt(g.text_enc, g._id) };
      })),
    };
  },
});
export const sendMessage = mutation({
  args: { token: v.string(), text: v.string(), urgent: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (!seesCalls(me)) forbidden();
    const text = t(a.text, 1000, 'Message', true);
    if (a.urgent && !isStaff(me)) bad('Only dispatch can send an alert to all phones');
    const recent = await ctx.db.query("messages").withIndex("by_at", (q) => q.gt("at", Date.now() - 60_000)).take(200);
    if (recent.filter((m) => m.author_id === me.id).length >= 30) bad('Slow down - too many messages in the last minute');
    const id = await ctx.db.insert("messages", { at: Date.now(), author_id: me.id, urgent: !!a.urgent, text_enc: '' });
    await ctx.db.patch(id, { text_enc: await encrypt(text, id) });
    if (a.urgent) {
      await audit(ctx, me, 'message.alert');
      await ctx.scheduler.runAfter(0, internal.pushNode.deliver, { audience: 'message', exclude: me.id, attempt: 1, alert: { title: `Dispatch (${me.unit_number})`, body: text, url: '/', tag: 'dispatch-msg', urgent: true } });
    }
    return null;
  },
});

// ---- Lookups and their administration
export const lookups = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token);
    const days = await ctx.db.query("stats_daily").withIndex("by_day").order("desc").take(60);
    const zones = [...new Set(days.flatMap((d) => d.by_zone.map((z) => z.k)))].filter((z) => z && z !== 'Unspecified' && z !== 'Other').sort().slice(0, 100);
    return {
      vehicles: (await ctx.db.query("vehicles").withIndex("by_call_sign").take(200)).map(({ _id, _creationTime, ...x }) => ({ id: _id, ...x })),
      hospitals: (await ctx.db.query("hospitals").withIndex("by_name").take(200)).map(({ _id, _creationTime, ...x }) => ({ id: _id, ...x })),
      zones,
    };
  },
});
export const saveVehicle = mutation({
  args: { token: v.string(), id: v.optional(v.id("vehicles")), call_sign: v.string(), kind: v.optional(v.string()), station: v.optional(v.string()), in_service: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'service'] });
    const row = { call_sign: t(a.call_sign, 30, 'Call sign', true), kind: t(a.kind, 40, 'Type') || 'Ambulance', station: t(a.station, 80, 'Station'), in_service: a.in_service ?? true };
    const clash = await ctx.db.query("vehicles").withIndex("by_call_sign", (q) => q.eq("call_sign", row.call_sign)).unique();
    if (clash && clash._id !== a.id) bad('That call sign is already in use');
    if (a.id) { if (!(await ctx.db.get(a.id))) notFound(); await ctx.db.patch(a.id, row); }
    const id = a.id ?? await ctx.db.insert("vehicles", row);
    await audit(ctx, me, a.id ? 'vehicle.update' : 'vehicle.create', 'vehicle', id, row);
    return { id };
  },
});
export const saveHospital = mutation({
  args: { token: v.string(), id: v.optional(v.id("hospitals")), name: v.string(), code: v.optional(v.string()), active: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin'] });
    const row = { name: t(a.name, 120, 'Name', true), code: t(a.code, 20, 'Code'), active: a.active ?? true };
    const clash = await ctx.db.query("hospitals").withIndex("by_name", (q) => q.eq("name", row.name)).unique();
    if (clash && clash._id !== a.id) bad('That hospital already exists');
    if (a.id) { if (!(await ctx.db.get(a.id))) notFound(); await ctx.db.patch(a.id, row); }
    const id = a.id ?? await ctx.db.insert("hospitals", row);
    await audit(ctx, me, a.id ? 'hospital.update' : 'hospital.create', 'hospital', id, row);
    return { id };
  },
});

// ---- Fleet
export const fleet = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token);
    const vehicles = await ctx.db.query("vehicles").withIndex("by_call_sign").take(200);
    const recent = await ctx.db.query("vehicle_logs").withIndex("by_at", (q) => q.gt("at", Date.now() - 60 * DAY)).order("desc").take(200);
    const issues = await ctx.db.query("vehicle_logs").withIndex("by_open_issue", (q) => q.eq("open_issue", true)).order("desc").take(200);
    const all = [...new Map([...issues, ...recent].map((l) => [l._id, l])).values()].sort((x, y) => y.at - x.at);
    const sign = new Map(vehicles.map((x) => [x._id as string, x.call_sign]));
    return {
      vehicles: await Promise.all(vehicles.map(async ({ _id, _creationTime, ...x }) => {
        const logs = await ctx.db.query("vehicle_logs").withIndex("by_vehicle", (q) => q.eq("vehicle_id", _id)).order("desc").take(100);
        return { id: _id, ...x, last_check: logs.find((l) => l.kind === 'check')?.at ?? null, open_issues: issues.filter((l) => l.vehicle_id === _id).length };
      })),
      logs: await Promise.all(all.map(async (l) => ({ id: l._id, at: l.at, vehicle_id: l.vehicle_id, kind: l.kind, ok: l.ok, odometer: l.odometer, notes: l.notes, resolved_at: l.resolved_at, call_sign: sign.get(l.vehicle_id) ?? '?', unit_number: (await ctx.db.get(l.member_id))?.unit_number }))),
    };
  },
});
export const addVehicleLog = mutation({
  args: { token: v.string(), vehicle_id: v.id("vehicles"), kind: v.string(), ok: v.optional(v.boolean()), odometer: v.optional(v.number()), notes: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'service', 'member', 'supervisor'] });
    if (!(VEHICLE_LOG_KINDS as readonly string[]).includes(a.kind)) bad('Unknown entry type');
    if (!(await ctx.db.get(a.vehicle_id))) notFound();
    const ok = a.kind === 'issue' ? false : a.ok ?? true, notes = t(a.notes, 2000, 'Notes');
    if (!ok && !notes) bad('Describe the problem');
    if (a.odometer !== undefined && (!Number.isInteger(a.odometer) || a.odometer < 0 || a.odometer > 9_999_999)) bad('Check the odometer reading');
    await ctx.db.insert("vehicle_logs", { vehicle_id: a.vehicle_id, at: Date.now(), member_id: me.id, kind: a.kind, ok, odometer: a.odometer, notes, open_issue: !ok });
    return null;
  },
});
export const resolveVehicleLog = mutation({
  args: { token: v.string(), id: v.id("vehicle_logs") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'service'] });
    const l = await ctx.db.get(a.id);
    if (!l || !l.open_issue) notFound();
    await ctx.db.patch(a.id, { open_issue: false, resolved_at: Date.now(), resolved_by: me.id });
    return null;
  },
});

// ---- Stock
export const stock = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token);
    return {
      locations: (await ctx.db.query("stock_locations").withIndex("by_name").take(100)).map(({ _id, _creationTime, ...x }) => ({ id: _id, ...x })),
      items: (await ctx.db.query("stock_items").withIndex("by_name").take(1000)).map(({ _id, _creationTime, ...x }) => ({ id: _id, ...x })).sort((x, y) => x.category.localeCompare(y.category) || x.name.localeCompare(y.name)),
      levels: (await ctx.db.query("stock_levels").take(8000)).map(({ _id, _creationTime, ...x }) => x),
    };
  },
});
export const stockMoves = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token);
    const rows = await ctx.db.query("stock_moves").withIndex("by_at").order("desc").take(200);
    return {
      moves: await Promise.all(rows.map(async (s) => ({
        id: s._id, at: s.at, delta: s.delta, qty_after: s.qty_after, reason: s.reason, note: s.note, item: (await ctx.db.get(s.item_id))?.name,
        location: (await ctx.db.get(s.location_id))?.name, unit_number: (await ctx.db.get(s.member_id))?.unit_number,
      }))),
    };
  },
});
export const saveStockItem = mutation({
  args: { token: v.string(), id: v.optional(v.id("stock_items")), name: v.string(), category: v.optional(v.string()), unit: v.optional(v.string()), active: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'service'] });
    const row = { name: t(a.name, 120, 'Name', true), category: t(a.category, 60, 'Category') || 'General', unit: t(a.unit, 20, 'Unit') || 'each', active: a.active ?? true };
    const clash = await ctx.db.query("stock_items").withIndex("by_name", (q) => q.eq("name", row.name)).unique();
    if (clash && clash._id !== a.id) bad('An item with that name already exists');
    if (a.id) { await ctx.db.patch(a.id, row); return { id: a.id }; }
    return { id: await ctx.db.insert("stock_items", row) };
  },
});
export const addStockLocation = mutation({
  args: { token: v.string(), name: v.string(), vehicle_id: v.optional(v.id("vehicles")) },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { roles: ['admin', 'service'] });
    const name = t(a.name, 80, 'Name', true);
    if (await ctx.db.query("stock_locations").withIndex("by_name", (q) => q.eq("name", name)).unique()) bad('A location with that name already exists');
    return { id: await ctx.db.insert("stock_locations", { name, vehicle_id: a.vehicle_id, active: true }) };
  },
});
// Every change in quantity is a recorded movement. `set_qty` is a physical count; `delta` adds or removes.
export const moveStock = mutation({
  args: {
    token: v.string(), item_id: v.id("stock_items"), location_id: v.id("stock_locations"), delta: v.optional(v.number()), set_qty: v.optional(v.number()),
    reason: v.string(), note: v.optional(v.string()), min_qty: v.optional(v.number()), expires_on: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'service', 'member', 'supervisor'] });
    const manager = has(me, 'admin', 'service');
    if (!(STOCK_REASONS as readonly string[]).includes(a.reason)) bad('Unknown reason');
    for (const n of [a.delta, a.set_qty, a.min_qty]) if (n !== undefined && (!Number.isInteger(n) || Math.abs(n) > 100_000)) bad('Quantities must be whole numbers');
    if ((a.set_qty ?? 0) < 0 || (a.min_qty ?? 0) < 0 || !isDate(a.expires_on ?? undefined)) bad('Check the quantities and date');
    // Crews record what they used; counts, restocks and minimums belong to the service unit.
    if (!manager && (a.reason !== 'used' || a.set_qty !== undefined || a.min_qty !== undefined || a.expires_on !== undefined || (a.delta ?? 0) >= 0))
      bad('Members can only record items used. Ask a service member to restock or recount.');
    if (a.delta !== undefined && a.set_qty !== undefined) bad('Give either a change or a counted quantity, not both');
    if (a.delta === undefined && a.set_qty === undefined && a.min_qty === undefined && a.expires_on === undefined) bad('Nothing to change');
    if (!(await ctx.db.get(a.item_id)) || !(await ctx.db.get(a.location_id))) bad('Unknown item or location');
    const now = Date.now();
    const cur = await ctx.db.query("stock_levels").withIndex("by_item_location", (q) => q.eq("item_id", a.item_id).eq("location_id", a.location_id)).unique();
    const before = cur?.qty ?? 0, next = a.set_qty ?? before + (a.delta ?? 0);
    if (next < 0) bad(`Only ${before} on hand at this location`);
    const row = { qty: next, min_qty: a.min_qty ?? cur?.min_qty ?? 0, expires_on: a.expires_on !== undefined ? a.expires_on ?? undefined : cur?.expires_on, updated_at: now };
    if (cur) await ctx.db.patch(cur._id, row); else await ctx.db.insert("stock_levels", { item_id: a.item_id, location_id: a.location_id, ...row });
    if (next !== before) await ctx.db.insert("stock_moves", { at: now, member_id: me.id, item_id: a.item_id, location_id: a.location_id, delta: next - before, qty_after: next, reason: a.reason, note: t(a.note, 300, 'Note') });
    return { qty: next };
  },
});

// ---- Certificates
export const credentials = query({
  args: { token: v.string(), member_id: v.id("members") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (a.member_id !== me.id && !has(me, 'admin', 'supervisor', 'board')) forbidden();
    const rows = await ctx.db.query("credentials").withIndex("by_member", (q) => q.eq("member_id", a.member_id)).take(100);
    return { credentials: rows.map(({ _id, _creationTime, ...x }) => ({ id: _id, ...x })).sort((x, y) => (x.expires_on ?? '9').localeCompare(y.expires_on ?? '9')) };
  },
});
export const addCredential = mutation({
  args: { token: v.string(), member_id: v.id("members"), kind: v.string(), number: v.optional(v.string()), issued_on: v.optional(v.string()), expires_on: v.optional(v.string()), notes: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    if (!(CREDENTIAL_KINDS as readonly string[]).includes(a.kind) || !isDate(a.issued_on) || !isDate(a.expires_on)) bad('Check the certificate type and dates');
    if (!(await ctx.db.get(a.member_id))) notFound();
    await ctx.db.insert("credentials", { member_id: a.member_id, kind: a.kind, number: t(a.number, 60, 'Number'), issued_on: a.issued_on || undefined, expires_on: a.expires_on || undefined, notes: t(a.notes, 300, 'Notes') });
    await audit(ctx, me, 'credential.add', 'member', a.member_id, { kind: a.kind, expires_on: a.expires_on });
    return null;
  },
});
export const removeCredential = mutation({
  args: { token: v.string(), id: v.id("credentials") },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin', 'supervisor'] });
    const c = await ctx.db.get(a.id);
    if (!c) notFound();
    await ctx.db.delete(a.id);
    await audit(ctx, me, 'credential.remove', 'member', c!.member_id, { kind: c!.kind });
    return null;
  },
});

