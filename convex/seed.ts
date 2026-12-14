// Run from the command line only (these are internal functions; no client can call them):
//   npx convex run seed:admin            creates the first administrator and prints a one-time password
//   npx convex run seed:demo             fictional members, vehicles, stock and 90 days of made-up calls (never on the live deployment)
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { DISPOSITIONS, NATURES } from "../shared";
import { orgParts } from "./lib/access";
import { encryptJson, hashPassword, tempPassword } from "./lib/crypto";
import { DAY, HIST_DURATION, HIST_RESPONSE } from "./lib/limits";
import { bumpDay, bumpMember, histAdd, inc } from "./lib/rollup";

const memberBase = { phone: '', email: '', cert_level: 'None', active: true, on_duty: false, alerts: 'all' as const, must_change_password: true, totp_enabled: false, totp_last_step: 0, policy_ack_version: 0 };

export const insertAdmin = internalMutation({
  args: { unit: v.string(), password_hash: v.string() },
  handler: async (ctx, a) => {
    const existing = (await ctx.db.query("members").take(2000)).find((m) => m.active && m.roles.includes('admin'));
    if (existing) return { created: false, unit: existing.unit_number };
    await ctx.db.insert("members", { ...memberBase, unit_number: a.unit, unit_key: a.unit.toUpperCase(), first_name: 'System', last_name: 'Administrator', roles: ['admin'], password_hash: a.password_hash });
    return { created: true, unit: a.unit };
  },
});
export const admin = internalAction({
  args: { unit: v.optional(v.string()) },
  handler: async (ctx, a): Promise<string> => {
    const password = tempPassword();
    const r = await ctx.runMutation(internal.seed.insertAdmin, { unit: a.unit ?? 'ADMIN', password_hash: await hashPassword(password) });
    return r.created
      ? `Admin account created. Unit number: ${r.unit}  Temporary password: ${password}  (shown once; you will choose a new one at first sign-in)`
      : `An admin account already exists (unit ${r.unit}); nothing was created.`;
  },
});

export const insertDemoBase = internalMutation({
  args: { password_hash: v.string() },
  handler: async (ctx, a) => {
    if ((await ctx.db.query("calls").take(1)).length) return null;
    const rnd = (n: number) => Math.floor(Math.random() * n);
    const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
    const people: [string, string, string, any, string][] = [
      ['D-1', 'Dina', 'Demo', 'dispatcher', 'None'], ['S-1', 'Shmuel', 'Sample', 'supervisor', 'Paramedic'], ['B-1', 'Binyomin', 'Board', 'board', 'None'],
      ['V-1', 'Velvel', 'Service', 'service', 'None'], ['P-1', 'Pinchas', 'Privacy', 'privacy', 'None'],
      ...['Avi', 'Baruch', 'Chaim', 'Dovid', 'Eli', 'Feivel', 'Gedalya', 'Hershy', 'Itzik', 'Yanky', 'Kalman', 'Leib'].map((n, i) => [`H-${10 + i}`, n, 'Example', 'member', i % 4 === 0 ? 'Paramedic' : 'EMT'] as [string, string, string, any, string]),
    ];
    const members = [];
    for (const [unit, first, last, role, cert] of people) {
      const id = await ctx.db.insert("members", {
        ...memberBase, unit_number: unit, unit_key: unit.toUpperCase(), first_name: first, last_name: last, roles: [role], cert_level: cert, password_hash: a.password_hash,
        phone: `555-01${String(rnd(100)).padStart(2, '0')}`, cert_expires: day(rnd(700) - 20), cpr_expires: day(rnd(700) + 10), on_duty: role === 'member' && rnd(3) > 0,
      });
      if (role === 'member') members.push(id);
    }
    const vehicles = [];
    for (const [call_sign, station] of [['Bus 1', 'Main garage'], ['Bus 2', 'Main garage'], ['Bus 3', 'North garage']])
      vehicles.push(await ctx.db.insert("vehicles", { call_sign, station, kind: 'Ambulance', in_service: true }));
    const hospitals = [];
    for (const name of ['General Hospital (demo)', 'University Medical Center (demo)', "Children's Hospital (demo)"]) hospitals.push(await ctx.db.insert("hospitals", { name, code: '', active: true }));
    const locs = [];
    for (let i = 0; i < vehicles.length; i++) locs.push(await ctx.db.insert("stock_locations", { name: `Bus ${i + 1}`, vehicle_id: vehicles[i], active: true }));
    locs.push(await ctx.db.insert("stock_locations", { name: 'Main garage storeroom', active: true }));
    const supplies: [string, string, string, number][] = [
      ['Oxygen cylinder (D)', 'Airway', 'each', 2], ['Adult BVM', 'Airway', 'each', 2], ['Pediatric BVM', 'Airway', 'each', 1], ['Non-rebreather mask, adult', 'Airway', 'each', 6],
      ['Nasal cannula', 'Airway', 'each', 6], ['OPA set', 'Airway', 'set', 2], ['AED pads, adult', 'Cardiac', 'pair', 2], ['AED pads, pediatric', 'Cardiac', 'pair', 1],
      ['Aspirin 81 mg', 'Medications', 'bottle', 1], ['Oral glucose', 'Medications', 'tube', 3], ['Epinephrine auto-injector, adult', 'Medications', 'each', 2],
      ['Naloxone nasal 4 mg', 'Medications', 'each', 2], ['Trauma dressing', 'Trauma', 'each', 6], ['Tourniquet', 'Trauma', 'each', 2], ['Cervical collar, adjustable', 'Trauma', 'each', 3],
      ['Gloves, large', 'PPE', 'box', 2], ['N95 mask', 'PPE', 'each', 10], ['OB kit', 'General', 'each', 1], ['Glucometer strips', 'General', 'vial', 1],
    ];
    for (const [name, category, unit, min] of supplies) {
      const item = await ctx.db.insert("stock_items", { name, category, unit, active: true });
      for (const loc of locs) {
        const garage = loc === locs[locs.length - 1];
        await ctx.db.insert("stock_levels", { item_id: item, location_id: loc, qty: garage ? min * 4 + rnd(6) : Math.max(0, min - 1 + rnd(3)), min_qty: garage ? min * 2 : min,
          expires_on: category === 'Medications' || category === 'Cardiac' ? day(rnd(500) - 20) : undefined, updated_at: Date.now() });
      }
    }
    return { members, hospitals };
  },
});

export const insertDemoCalls = internalMutation({
  args: { members: v.array(v.id("members")), hospitals: v.array(v.id("hospitals")), start: v.number(), count: v.number() },
  handler: async (ctx, a) => {
    const rnd = (n: number) => Math.floor(Math.random() * n), pick = <T>(l: readonly T[]) => l[rnd(l.length)];
    const zones = ['North', 'South', 'East', 'West', 'Central'], streets = ['Maple Ave', 'Oak St', 'Elm St', 'Cedar Ln', 'Park Pl', 'Main St'];
    const creator = a.members[0];
    for (let i = 0; i < a.count; i++) {
      const n = a.start + i;
      const at = Date.now() - (rnd(90) + 1) * DAY - rnd(DAY), t = orgParts(at);
      const roll = (20 + rnd(70)) * 1000, scene = roll + (60 + rnd(260)) * 1000, done = scene + (600 + rnd(2400)) * 1000;
      const disposition = pick([...DISPOSITIONS, 'Transported', 'Transported', 'RMA / refusal']), transported = disposition === 'Transported';
      const hospital = transported ? pick(a.hospitals) : undefined, nature = pick(NATURES), zone = pick(zones), priority = 1 + rnd(3);
      const id = await ctx.db.insert("calls", {
        request_id: `demo-${n}`, call_number: `${t.year2}-${String(n).padStart(6, '0')}`, created_at: at, created_by: creator, priority, nature, zone, details_enc: '',
        status: 'closed', open: false, disposition, hospital_id: hospital, dispatched_at: at + 5000, enroute_at: at + roll, on_scene_at: at + scene,
        transporting_at: transported ? at + scene + 500_000 : undefined, at_hospital_at: transported ? at + scene + 1_100_000 : undefined, closed_at: at + done,
        event_seq: 0, needs_pcr: false, day: t.day, alarms: [], alert: { sent: 0, failed: 0, attempts: 0 },
      });
      await ctx.db.patch(id, { details_enc: await encryptJson({ address: `${100 + rnd(900)} ${pick(streets)} (demo)`, apt: '', cross_street: '', callback_phone: '555-0100', caller_name: '', patient_info: '', notes: 'Demo call' }, id) });
      for (const m of new Set([pick(a.members), pick(a.members)])) {
        const mine = at + scene + rnd(90) * 1000;
        await ctx.db.insert("call_responders", { call_id: id, member_id: m, status: 'cleared', call_open: false, dispatched_at: at + 5000, enroute_at: at + roll, on_scene_at: mine, cleared_at: at + done, changed_at: at + done });
        await bumpMember(ctx, m, at, (s) => ({ calls: s.calls + 1, arrived: s.arrived + 1, last_call: Math.max(s.last_call, at), scene_hist: histAdd(s.scene_hist, mine - at - 5000, HIST_RESPONSE) }));
      }
      const hospitalName = hospital ? (await ctx.db.get(hospital))!.name : null;
      await bumpDay(ctx, t.day, (d) => ({
        calls: d.calls + 1, transported: d.transported + (transported ? 1 : 0), by_nature: inc(d.by_nature, nature), by_zone: inc(d.by_zone, zone), by_priority: inc(d.by_priority, `Priority ${priority}`),
        by_disposition: inc(d.by_disposition, disposition), by_hospital: hospitalName ? inc(d.by_hospital, hospitalName) : d.by_hospital, by_hour: d.by_hour.map((x, h) => (h === t.hour ? x + 1 : x)),
        roll_hist: histAdd(d.roll_hist, roll, HIST_RESPONSE), scene_hist: histAdd(d.scene_hist, scene, HIST_RESPONSE), total_hist: histAdd(d.total_hist, done, HIST_DURATION),
      }));
    }
    const key = `call-${orgParts(Date.now()).year2}`;
    const counter = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", key)).unique();
    const top = a.start + a.count - 1;
    if (counter) { if (counter.n < top) await ctx.db.patch(counter._id, { n: top }); } else await ctx.db.insert("counters", { name: key, n: top });
  },
});

export const demo = internalAction({
  args: {},
  handler: async (ctx): Promise<string> => {
    const password = tempPassword();
    const base = await ctx.runMutation(internal.seed.insertDemoBase, { password_hash: await hashPassword(password) });
    if (!base) return 'Calls already exist; demo data was not loaded.';
    for (let start = 1; start <= 420; start += 30) // small batches: each stays far inside the per-transaction limits
      await ctx.runMutation(internal.seed.insertDemoCalls, { members: base.members, hospitals: base.hospitals, start, count: 30 });
    return `Demo data loaded. Accounts D-1 (dispatcher), S-1 (supervisor), B-1 (board), V-1 (service), P-1 (privacy), H-10..H-21 (members) share this temporary password: ${password}`;
  },
});
