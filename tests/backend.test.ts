// Whole-backend tests: real Convex functions, schema, scheduler and encryption, run in-memory by convex-test.
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { randomBytes, totpAt } from "../convex/lib/crypto";
import { DEADLINE, DESK_TIMEOUT, SESSION_IDLE, UNIT_SILENT_AFTER } from "../convex/lib/limits";
import schema from "../convex/schema";

const modules = import.meta.glob("../convex/**/*.ts");
vi.mock("web-push", () => ({ setVapidDetails: () => {}, sendNotification: async () => ({}) })); // no network in tests
process.env.DATA_KEYS = `t1:${btoa(String.fromCharCode(...randomBytes(32)))}`;
process.env.REQUIRE_2FA_ROLES = '';
const mail = (unit: string) => `${unit.toLowerCase()}@test.invalid`;

type T = ReturnType<typeof convexTest>;
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e?.data?.code ?? `threw: ${e.message}`; } };

async function world() {
  const t = convexTest(schema, modules);
  const ids: Record<string, any> = {};
  await t.run(async (ctx) => {
    for (const [unit, roles] of [['A1', ['admin']], ['D1', ['dispatcher']], ['S1', ['supervisor']], ['H1', ['member']], ['H2', ['member']], ['H3', ['member']],
      ['B1', ['board']], ['V1', ['service']], ['P1', ['privacy']], ['BH1', ['board', 'member']]] as [string, any][])
      ids[unit] = await ctx.db.insert("members", {
        unit_number: unit, unit_key: unit, first_name: unit, last_name: 'Test', phone: '', email: mail(unit), roles, cert_level: 'EMT', active: true, on_duty: false, alerts: 'all',
        totp_enabled: false, totp_last_step: 0, policy_ack_version: 1,
      });
    ids.hospital = await ctx.db.insert("hospitals", { name: 'Test General', code: '', active: true });
  });
  const tokens: Record<string, string> = {};
  // Clerk is stood in for by a verified identity carrying the member's email.
  const login = async (unit: string, totp?: string, identity: object = {}) =>
    (await t.withIdentity({ email: mail(unit), emailVerified: true, ...identity }).action(api.auth.login, { totp })).token as string;
  for (const u of ['A1', 'D1', 'S1', 'H1', 'H2', 'H3', 'B1', 'V1', 'P1', 'BH1']) tokens[u] = await login(u);
  return { t, ids, tok: tokens, login };
}
const details = { address: '12 Secret Lane', apt: '3B', callback_phone: '555-0199', notes: 'door code 4711' };
const newCall = (t: T, token: string, extra: object = {}) =>
  t.mutation(api.calls.create, { token, request_id: `req-${Math.random()}-${Math.random()}`, priority: 1, nature: 'Chest pain', zone: 'North', details, ...extra });
const dump = (t: T, table: any) => t.run(async (ctx) => JSON.stringify(await ctx.db.query(table).take(500)));

describe("sign-in and sessions", () => {
  test("only a verified Clerk identity whose email is on the roster gets a session", async () => {
    const { t, ids, login } = await world();
    expect(await code(t.action(api.auth.login, {}))).toBe('unauthenticated');                       // no Clerk sign-in at all
    expect(await code(login('H3', undefined, { emailVerified: false }))).toBe('email_unverified');
    expect(await code(login('NOPE'))).toBe('not_on_roster');
    expect(typeof (await login('H3', undefined, { email: 'H3@Test.Invalid' }))).toBe('string');      // email is case-insensitive
    expect(await code(login('H3', undefined, { last_sign_in_at: Date.now() - 13 * 3600_000 }))).toBe('unauthenticated'); // stale Clerk sign-in
    await t.run((ctx) => ctx.db.patch(ids.H3, { active: false }));
    expect(await code(login('H3'))).toBe('not_on_roster');
    expect(await code(t.query(api.calls.board, { token: 'not-a-token' }))).toBe('unauthenticated');
  });

  test("new member -> must sign agreement -> in; admin reset signs out everywhere; emails are unique", async () => {
    const { t, ids, tok, login } = await world();
    await t.mutation(api.members.resetAccess, { token: tok.A1, id: ids.H3 });
    expect(await code(t.query(api.calls.board, { token: tok.H3 }))).toBe('unauthenticated'); // old sessions died with the reset
    await t.run((ctx) => ctx.db.patch(ids.H3, { policy_ack_version: 0 }));
    const token = await login('H3');
    expect(await code(t.query(api.calls.board, { token }))).toBe('policy_ack_required');
    await t.mutation(api.auth.policyAck, { token, name: 'H3 Test' });
    expect(await code(t.query(api.calls.board, { token }))).toBe('ok');
    const fresh = { unit_number: 'N1', first_name: 'New', last_name: 'Member', roles: ['member' as const], cert_level: 'EMT' };
    expect(await code(t.mutation(api.members.create, { token: tok.A1, ...fresh }))).toBe('bad_request');                    // no email, no sign-in
    expect(await code(t.mutation(api.members.create, { token: tok.A1, ...fresh, email: 'H1@test.invalid' }))).toBe('bad_request'); // taken
    await t.mutation(api.members.create, { token: tok.A1, ...fresh, email: 'N1@test.invalid' });
    expect(typeof (await login('N1'))).toBe('string');
  });

  test("two-step verification: enrol, required at sign-in, codes cannot be replayed", async () => {
    const { t, ids, tok, login } = await world();
    const { secret } = await t.action(api.auth.totpSetup, { token: tok.H1 });
    const step = Math.floor(Date.now() / 30_000);
    expect(await code(t.mutation(api.auth.totpEnable, { token: tok.H1, code: '000000' }))).toBe('invalid_totp');
    await t.mutation(api.auth.totpEnable, { token: tok.H1, code: await totpAt(secret, step) });
    expect(await code(login('H1'))).toBe('totp_required');
    expect(await code(login('H1', await totpAt(secret, step)))).toBe('invalid_totp');
    expect(typeof (await login('H1', await totpAt(secret, step + 1)))).toBe('string');
    for (let i = 0; i < 5; i++) expect(await code(login('H1', '000000'))).toBe('invalid_totp');
    expect(await code(login('H1', await totpAt(secret, step + 2)))).toBe('locked'); // wrong codes lock the member's sign-in
    expect(await code(t.mutation(api.auth.totpDisable, { token: tok.H1, code: '000000' }))).toBe('invalid_totp');
    await t.run((ctx) => ctx.db.patch(ids.H1, { totp_last_step: 0 })); // let the current code count as fresh
    await t.mutation(api.auth.totpDisable, { token: tok.H1, code: await totpAt(secret, step) });
    expect((await t.query(api.auth.me, { token: tok.H1 })).me.totp_enabled).toBe(false);
    expect(await dump(t, "members")).not.toContain(secret);
  });

  test("privileged roles are held at the door until two-step verification is on", async () => {
    const { t, tok } = await world();
    process.env.REQUIRE_2FA_ROLES = 'admin,supervisor,privacy';
    try {
      expect(await code(t.query(api.pcr.list, { token: tok.S1, scope: 'review' }))).toBe('totp_setup_required');
      expect((await t.query(api.auth.me, { token: tok.S1 })).me.gate).toBe('totp_setup');
      expect(await code(t.query(api.calls.board, { token: tok.H1 }))).toBe('ok');
    } finally { process.env.REQUIRE_2FA_ROLES = ''; }
  });

  test("idle sessions expire; deactivation and role changes end sessions at once", async () => {
    const { t, ids, tok } = await world();
    const base = { first_name: 'H2', last_name: 'Test', cert_level: 'EMT', unit_number: 'H2' };
    await t.mutation(api.members.update, { token: tok.A1, id: ids.H2, ...base, email: mail('H2'), roles: ['member', 'dispatcher'] });
    expect(await code(t.query(api.calls.board, { token: tok.H2 }))).toBe('unauthenticated');
    expect(await code(t.mutation(api.members.update, { token: tok.A1, id: ids.A1, ...base, email: mail('A1'), unit_number: 'A1', roles: ['member'] }))).toBe('bad_request'); // last admin
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(SESSION_IDLE + 1000);
      expect(await code(t.query(api.calls.board, { token: tok.H1 }))).toBe('unauthenticated');
      await t.mutation(internal.watchdog.housekeeping, {});
      expect(await t.run(async (ctx) => (await ctx.db.query("sessions").take(100)).length)).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("dispatch", () => {
  test("only dispatch creates calls; details are encrypted; creation is idempotent", async () => {
    const { t, tok } = await world();
    expect(await code(newCall(t, tok.H1))).toBe('forbidden');
    expect(await code(newCall(t, tok.D1, { priority: 9 }))).toBe('bad_request');
    const a = await t.mutation(api.calls.create, { token: tok.D1, request_id: 'same-request-id', priority: 1, nature: 'Chest pain', details });
    const b = await t.mutation(api.calls.create, { token: tok.D1, request_id: 'same-request-id', priority: 1, nature: 'Chest pain', details });
    expect(a.call_number).toMatch(/^\d\d-000001$/);
    expect(b).toMatchObject({ id: a.id, duplicate: true });
    const raw = await dump(t, "calls");
    for (const secret of ['Secret Lane', '4711', '555-0199']) expect(raw).not.toContain(secret);
    const board = await t.query(api.calls.board, { token: tok.H1 });
    expect(board.calls).toHaveLength(1);
    expect(board.calls[0].details!.address).toBe('12 Secret Lane');
    expect((await t.query(api.calls.board, { token: tok.B1 })).calls).toEqual([]); // board members see no calls
  });

  test("unit progress rolls up; a unit cannot go backwards; repeats are harmless", async () => {
    const { t, ids, tok } = await world();
    const { id } = await newCall(t, tok.D1);
    const status = async () => (await t.run((ctx) => ctx.db.get(id)))!;
    const set = (who: string, member: string, s: any) => t.mutation(api.calls.setStatus, { token: tok[who], id, member_id: ids[member], status: s });
    await t.mutation(api.calls.addResponder, { token: tok.D1, id, member_id: ids.H1 });
    expect((await status()).status).toBe('dispatched');
    await t.mutation(api.calls.addResponder, { token: tok.D1, id, member_id: ids.H1 }); // duplicate assign: no-op
    await t.mutation(api.calls.addResponder, { token: tok.H2, id }); // self-respond
    expect((await status()).status).toBe('enroute');
    expect(await code(t.mutation(api.calls.addResponder, { token: tok.V1, id }))).toBe('forbidden');
    expect(await code(set('H2', 'H1', 'on_scene'))).toBe('forbidden');
    await set('H1', 'H1', 'on_scene');
    await set('H1', 'H1', 'on_scene'); // double tap
    expect(await code(set('H1', 'H1', 'enroute'))).toBe('bad_request');
    await set('D1', 'H1', 'enroute'); // dispatch may correct a mis-tap
    const c = await status();
    expect(c.on_scene_at).toBeTypeOf('number'); // first-reached times are never rewritten
    const events = await t.run(async (ctx) => (await ctx.db.query("call_events").withIndex("by_call", (q) => q.eq("call_id", id)).take(100)).map((e) => e.seq));
    expect(events).toEqual(events.map((_, i) => i + 1)); // gapless, ordered event sequence
    expect((await t.query(api.members.list, { token: tok.D1 })).members.find((m) => m.unit_number === 'H1')!.busy).toBe(true);
    await t.mutation(api.calls.addNote, { token: tok.H1, id, text: 'pt in rear bedroom' });
    expect(await dump(t, "call_events")).not.toContain('rear bedroom');
    expect(await code(t.mutation(api.calls.close, { token: tok.H1, id, cancel: true }))).toBe('forbidden');
    await t.mutation(api.calls.close, { token: tok.H1, id, disposition: 'Transported', hospital_id: ids.hospital });
    expect((await status())).toMatchObject({ status: 'closed', open: false, needs_pcr: true });
    expect(await code(set('H1', 'H1', 'enroute'))).toBe('bad_request');
  });

  test("closed calls: crew and staff only, and every look is audited", async () => {
    const { t, ids, tok } = await world();
    const { id } = await newCall(t, tok.D1);
    await t.mutation(api.calls.addResponder, { token: tok.H1, id });
    await t.mutation(api.calls.close, { token: tok.H1, id, disposition: 'RMA / refusal' });
    expect(await code(t.query(api.calls.detail, { token: tok.H1, id }))).toBe('needs_open'); // no grant, no data
    expect(await code(t.mutation(api.calls.open, { token: tok.H3, id }))).toBe('restricted');
    for (const u of ['B1', 'V1', 'P1']) expect(await code(t.mutation(api.calls.open, { token: tok[u], id }))).toBe('forbidden');
    await t.mutation(api.calls.open, { token: tok.H1, id });
    expect((await t.query(api.calls.detail, { token: tok.H1, id })).call.details!.apt).toBe('3B');
    expect(await code(t.query(api.calls.detail, { token: tok.H2, id }))).toBe('needs_open'); // grants are per session
    const log = await t.query(api.privacy.auditLog, { token: tok.P1, entity_id: id });
    expect(log.rows.filter((r) => r.action === 'call.view').map((r) => r.unit_number)).toEqual(['H1']);
    const hist = await t.query(api.calls.history, { token: tok.D1 });
    expect(hist.calls[0].details).toBeNull(); // history never carries addresses
    expect((await t.query(api.calls.history, { token: tok.H3 })).calls).toEqual([]);
    expect(ids.H1).toBeTruthy();
  });
});

describe("deadline watchdog", () => {
  test("an unanswered call raises alarms at each deadline without anyone watching", async () => {
    vi.useFakeTimers();
    try {
      const { t, tok } = await world();
      const { id } = await newCall(t, tok.D1);
      const alarms = async () => (await t.run((ctx) => ctx.db.get(id)))!.alarms.map((a) => `${a.kind}${a.cleared_at ? ':cleared' : ''}`);
      vi.advanceTimersByTime(DEADLINE.unassigned[0] - 2000);
      await t.finishInProgressScheduledFunctions();
      expect(await alarms()).toEqual([]);
      vi.advanceTimersByTime(4000);
      await t.finishInProgressScheduledFunctions();
      expect(await alarms()).toEqual(['unassigned']);
      await t.mutation(api.calls.addResponder, { token: tok.H1, id }); // a unit responds: that alarm clears itself
      expect(await alarms()).toEqual(['unassigned:cleared']);
      vi.advanceTimersByTime(DEADLINE.not_on_scene[0]);
      await t.finishInProgressScheduledFunctions();
      expect(await alarms()).toEqual(['unassigned:cleared', 'not_on_scene']);
      await t.mutation(internal.watchdog.sweep, {}); // the backstop sweep is idempotent: no duplicates
      expect(await alarms()).toEqual(['unassigned:cleared', 'not_on_scene']);
      const events = await t.run(async (ctx) => (await ctx.db.query("call_events").withIndex("by_call", (q) => q.eq("call_id", id)).take(100)).filter((e) => e.kind === 'alarm').length);
      expect(events).toBe(2);
      vi.advanceTimersByTime(UNIT_SILENT_AFTER);
      await t.mutation(internal.watchdog.sweep, {});
      expect(await alarms()).toContain('unit_silent');
    } finally { vi.useRealTimers(); }
  });

  test("the sweep alone catches a call whose timers were lost", async () => {
    vi.useFakeTimers();
    try {
      const { t, tok } = await world();
      const { id } = await newCall(t, tok.D1, { priority: 2 });
      await t.run(async (ctx) => { for (const s of await ctx.db.system.query("_scheduled_functions").take(50)) await ctx.scheduler.cancel(s._id); });
      vi.advanceTimersByTime(DEADLINE.not_enroute[1] + 1000);
      await t.mutation(internal.watchdog.sweep, {});
      expect((await t.run((ctx) => ctx.db.get(id)))!.alarms.map((a) => a.kind)).toEqual(['unassigned', 'not_enroute']);
    } finally { vi.useRealTimers(); }
  });

  test("open calls with no dispatcher on the desk is an alarm; it clears when the desk returns", async () => {
    vi.useFakeTimers();
    try {
      const { t, tok } = await world();
      expect(await code(t.mutation(api.watchdog.desk, { token: tok.H1, on: true }))).toBe('forbidden');
      await t.mutation(api.watchdog.desk, { token: tok.D1, on: true });
      await newCall(t, tok.D1);
      await t.mutation(internal.watchdog.sweep, {});
      expect((await t.query(api.calls.board, { token: tok.H1 })).console.map((c) => c.unit_number)).toEqual(['D1']);
      vi.advanceTimersByTime(DESK_TIMEOUT + 1000); // dispatcher's browser died: no heartbeat
      await t.mutation(internal.watchdog.sweep, {});
      const board = await t.query(api.calls.board, { token: tok.H1 });
      expect(board.console).toEqual([]);
      expect(board.system.map((s) => s.kind)).toEqual(['desk_unattended']);
      await t.mutation(api.watchdog.desk, { token: tok.D1, on: true });
      await t.mutation(internal.watchdog.sweep, {});
      expect((await t.query(api.calls.board, { token: tok.H1 })).system).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe("patient care reports", () => {
  async function closedCall() {
    const w = await world();
    const { id } = await newCall(w.t, w.tok.D1);
    await w.t.mutation(api.calls.addResponder, { token: w.tok.H1, id });
    await w.t.mutation(api.calls.addResponder, { token: w.tok.H2, id });
    await w.t.mutation(api.calls.setStatus, { token: w.tok.H1, id, member_id: w.ids.H1, status: 'on_scene' });
    await w.t.mutation(api.calls.close, { token: w.tok.H1, id, disposition: 'Transported', hospital_id: w.ids.hospital });
    return { ...w, callId: id };
  }
  const fill = (d: any, hospital: string) => ({
    ...d, patient: { ...d.patient, first_name: 'Ploni', last_name: 'Almoni', age: 71, sex: 'M' }, history: { ...d.history, chief_complaint: 'Crushing chest pain' },
    assessment: { ...d.assessment, impression: 'Chest pain - cardiac' }, vitals: [{ time: '10:02', bp: '150/90', pulse: 96, resp: 18, spo2: 95 }],
    narrative: 'Found pt seated, alert, c/o substernal chest pain x 30 min. O2 applied, transported.',
    disposition: { ...d.disposition, outcome: 'Transported', hospital_id: hospital }, signatures: { ...d.signatures, crew: 'H1 Test' },
  });

  test("draft, optimistic lock, completeness, review, lock, addendum, statistics", async () => {
    const { t, ids, tok, callId } = await closedCall();
    expect(await code(t.mutation(api.pcr.create, { token: tok.D1, call_id: callId }))).toBe('forbidden');
    expect((await t.query(api.pcr.list, { token: tok.H1, scope: 'mine' })).missing).toHaveLength(1);
    const { id } = await t.mutation(api.pcr.create, { token: tok.H1, call_id: callId });
    expect((await t.query(api.pcr.list, { token: tok.H1, scope: 'mine' })).missing).toHaveLength(0);
    const doc = await t.query(api.pcr.get, { token: tok.H1, id });
    expect(doc.canEdit).toBe(true);
    expect(await code(t.mutation(api.pcr.submit, { token: tok.H1, id }))).toBe('incomplete');
    const data = fill(doc.data, ids.hospital);
    await t.mutation(api.pcr.open, { token: tok.H2, id });
    expect((await t.query(api.pcr.get, { token: tok.H2, id })).canEdit).toBe(false);
    expect(await code(t.mutation(api.pcr.save, { token: tok.H2, id, version: 1, data }))).toBe('forbidden'); // crew can read, only the author edits
    expect((await t.mutation(api.pcr.save, { token: tok.H1, id, version: 1, data })).version).toBe(2);
    expect(await code(t.mutation(api.pcr.save, { token: tok.H1, id, version: 1, data }))).toBe('conflict'); // stale tab
    const raw = await dump(t, "pcrs");
    for (const secret of ['Almoni', 'Crushing', 'substernal']) expect(raw).not.toContain(secret);
    expect(await code(t.mutation(api.pcr.open, { token: tok.D1, id }))).toBe('restricted');
    await t.mutation(api.pcr.submit, { token: tok.H1, id });
    expect(await code(t.mutation(api.pcr.save, { token: tok.H1, id, version: 2, data }))).toBe('bad_request');
    expect(await code(t.mutation(api.pcr.review, { token: tok.H1, id, decision: 'approve' }))).toBe('forbidden');
    expect(await code(t.mutation(api.pcr.review, { token: tok.S1, id, decision: 'return' }))).toBe('bad_request'); // needs a note
    await t.mutation(api.pcr.review, { token: tok.S1, id, decision: 'return', note: 'Add second vitals' });
    expect((await t.query(api.pcr.get, { token: tok.H1, id })).review_note).toBe('Add second vitals');
    await t.mutation(api.pcr.save, { token: tok.H1, id, version: 2, data });
    await t.mutation(api.pcr.submit, { token: tok.H1, id });
    await t.mutation(api.pcr.review, { token: tok.S1, id, decision: 'approve' });
    // Locked for good: no function can edit, resubmit, re-review or delete it.
    for (const attempt of [t.mutation(api.pcr.save, { token: tok.H1, id, version: 3, data }), t.mutation(api.pcr.submit, { token: tok.H1, id }),
      t.mutation(api.pcr.review, { token: tok.S1, id, decision: 'return', note: 'x' }), t.mutation(api.pcr.remove, { token: tok.A1, id })])
      expect(await code(attempt)).toBe('bad_request');
    await t.mutation(api.pcr.addAddendum, { token: tok.H1, id, text: 'Correction: BP was 150/95' });
    await t.mutation(api.pcr.open, { token: tok.S1, id });
    expect((await t.query(api.pcr.get, { token: tok.S1, id })).addenda[0].text).toBe('Correction: BP was 150/95');
    const actions = (await t.query(api.privacy.auditLog, { token: tok.P1, entity_id: id })).rows.map((r) => r.action);
    for (const a of ['pcr.create', 'pcr.view', 'pcr.submit', 'pcr.approve', 'pcr.addendum']) expect(actions).toContain(a);

    const s = await t.query(api.stats.summary, { token: tok.B1, from: '2020-01-01', to: '2020-12-31' });
    expect(s.totals.calls).toBe(0);
    const day = (await t.run((ctx) => ctx.db.get(callId)))!.day;
    const now = await t.query(api.stats.summary, { token: tok.B1, from: day, to: day });
    expect(now.totals).toMatchObject({ calls: 1, transported: 1 });
    expect(now.byNature[0]).toEqual({ label: 'Chest pain', n: 1 });
    expect(now.times.measured).toBe(1);
    expect(now.outcomes[0].label).toBe('Transported');
    expect(now.ages[0].label).toBe('65-79');
    expect(await code(t.query(api.stats.summary, { token: tok.H1, from: day, to: day }))).toBe('forbidden');
    const mem = (await t.query(api.stats.members, { token: tok.S1, from: day, to: day })).members;
    expect(mem.find((m) => m.unit_number === 'H1')).toMatchObject({ calls: 1, arrived: 1, pcrs: 1 });
    const exp = await t.mutation(api.stats.exportCalls, { token: tok.S1, from: day, to: day });
    expect(JSON.stringify(exp.rows)).not.toContain('Secret');
    expect(exp.rows).toHaveLength(1);
  });

  test("emergency access: reason, time limit, audit, independent review; disclosures; incidents", async () => {
    const { t, ids, tok, callId } = await closedCall();
    const { id } = await t.mutation(api.pcr.create, { token: tok.H1, call_id: callId });
    for (const u of ['B1', 'V1', 'P1']) {
      expect(await code(t.mutation(api.pcr.open, { token: tok[u], id }))).toBe('forbidden');
      expect(await code(t.mutation(api.privacy.requestEmergency, { token: tok[u], entity: 'pcr', entity_id: id, reason: 'I would like to see this record' }))).toBe('forbidden');
    }
    expect(await code(t.mutation(api.privacy.requestEmergency, { token: tok.D1, entity: 'pcr', entity_id: id, reason: 'because' }))).toBe('bad_request');
    await t.mutation(api.privacy.requestEmergency, { token: tok.D1, entity: 'pcr', entity_id: id, reason: 'ER physician called for the field vitals on this patient' });
    await t.mutation(api.pcr.open, { token: tok.D1, id });
    expect((await t.query(api.pcr.get, { token: tok.D1, id })).status).toBe('draft');
    const actions = (await t.query(api.privacy.auditLog, { token: tok.P1, entity_id: id })).rows.map((r) => r.action);
    expect(actions).toContain('emergency.access');
    expect(actions).toContain('pcr.view.emergency');
    const row = (await t.query(api.privacy.emergencyList, { token: tok.P1 })).rows[0];
    expect(row.unit_number).toBe('D1');
    expect(await code(t.mutation(api.privacy.reviewEmergency, { token: tok.S1, id: row.id, note: 'ok' }))).toBe('forbidden');
    await t.mutation(api.privacy.reviewEmergency, { token: tok.P1, id: row.id, note: 'Confirmed with ER charge nurse; appropriate.' });
    const rep = (await t.query(api.privacy.accessReport, { token: tok.P1, days: 1 })).rows.find((r) => r.unit_number === 'D1');
    expect(rep.emergency).toBeGreaterThanOrEqual(2);

    const d = { pcr_id: id, disclosed_on: '2026-01-05', purpose: 'Legal process / subpoena', recipient: 'Smith & Jones LLP', description: 'Full PCR, certified copy' };
    expect(await code(t.mutation(api.privacy.addDisclosure, { token: tok.H1, ...d }))).toBe('forbidden');
    await t.mutation(api.privacy.addDisclosure, { token: tok.P1, ...d });
    expect(await dump(t, "disclosures")).not.toContain('Smith');
    expect((await t.query(api.privacy.disclosures, { token: tok.P1, pcr_id: id })).rows[0].recipient).toBe('Smith & Jones LLP');

    const inc = await t.mutation(api.privacy.reportIncident, { token: tok.H1, title: 'Lost phone', details: 'Phone with the app signed in was left in a taxi.' });
    expect(await code(t.query(api.privacy.incidents, { token: tok.H1 }))).toBe('forbidden');
    const upd = { id: inc.id, status: 'closed' as const, severity: 'medium' as const };
    expect(await code(t.mutation(api.privacy.updateIncident, { token: tok.P1, ...upd, breach: null }))).toBe('bad_request');
    await t.mutation(api.privacy.updateIncident, { token: tok.P1, ...upd, breach: false, resolution: 'Sessions revoked, password reset; device was locked.' });
    expect((await t.query(api.privacy.incidents, { token: tok.P1 })).rows[0].details).toContain('taxi');
    expect((await t.query(api.privacy.workforce, { token: tok.P1 })).rows.find((r) => r.unit_number === 'H1')!.issues.length).toBeGreaterThan(0);
    expect(ids.P1).toBeTruthy();

    vi.useFakeTimers();
    try { // emergency access is time-limited
      vi.advanceTimersByTime(20 * 60_000); await t.mutation(api.auth.touch, { token: tok.D1 });
      vi.advanceTimersByTime(20 * 60_000); await t.mutation(api.auth.touch, { token: tok.D1 });
      vi.advanceTimersByTime(21 * 60_000);
      expect(await code(t.mutation(api.pcr.open, { token: tok.D1, id }))).toBe('restricted');
    } finally { vi.useRealTimers(); }
  });

  test("the audit trail is sealed, and tampering is detected", async () => {
    vi.useFakeTimers();
    try {
      const { t, tok } = await world();
      vi.advanceTimersByTime(10_000);
      await t.mutation(internal.watchdog.sealAudit, {});
      await t.mutation(api.auth.touch, { token: tok.P1 });
      expect(await t.query(api.privacy.verifyAudit, { token: tok.P1 })).toMatchObject({ intact: true, seals: [{ ok: true }] });
      await t.run(async (ctx) => { const e = (await ctx.db.query("audit_log").take(1))[0]; await ctx.db.patch(e._id, { unit_number: 'XX' }); }); // someone edits history
      expect((await t.query(api.privacy.verifyAudit, { token: tok.P1 })).intact).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

describe("encryption keys", () => {
  test("every encrypted field is covered by key rotation, and rotation keeps locked records readable", async () => {
    const { ENCRYPTED } = await import("../convex/maintenance");
    const inSchema = Object.entries(schema.tables).flatMap(([table, def]: [string, any]) =>
      Object.keys(def.validator.fields).filter((f) => f.endsWith('_enc')).map((f) => `${table}.${f}`));
    expect(ENCRYPTED.map(([t, f]) => `${t}.${f}`).sort()).toEqual(inSchema.sort());

    const { t, tok } = await world();
    const { id } = await newCall(t, tok.D1);
    await t.mutation(api.ops.sendMessage, { token: tok.D1, text: 'rotation test message' });
    const old = process.env.DATA_KEYS!;
    process.env.DATA_KEYS = `t2:${btoa(String.fromCharCode(...randomBytes(32)))},${old}`;
    try {
      expect(await t.action(internal.maintenance.rotateKeys, {})).toMatch(/^Done: [2-9]/);
      expect(await dump(t, "calls")).toContain('"details_enc":"v1.t2.');
      process.env.DATA_KEYS = process.env.DATA_KEYS.split(',')[0]; // the old key is retired
      expect((await t.query(api.calls.board, { token: tok.D1 })).calls.find((c) => c.id === id)!.details!.address).toBe('12 Secret Lane');
      expect((await t.query(api.ops.messages, { token: tok.D1 })).messages[0].text).toBe('rotation test message');
      expect(await t.action(internal.maintenance.rotateKeys, {})).toMatch(/^Nothing to do/);
    } finally { process.env.DATA_KEYS = old; }
  });
});

describe("operations", () => {
  test("messages are encrypted and limited to dispatch and members; alerts follow each member's preference", async () => {
    const { t, ids, tok } = await world();
    expect(await code(t.mutation(api.ops.sendMessage, { token: tok.H1, text: 'H1 available from 9 Hidden Ct', urgent: true }))).toBe('bad_request');
    await t.mutation(api.ops.sendMessage, { token: tok.H1, text: 'H1 available from 9 Hidden Ct' });
    await t.mutation(api.ops.sendMessage, { token: tok.D1, text: 'All units: garage door code changed', urgent: true });
    expect(await dump(t, "messages")).not.toContain('Hidden');
    expect((await t.query(api.ops.messages, { token: tok.D1 })).messages.map((m) => m.unit_number)).toEqual(['H1', 'D1']);
    for (const u of ['B1', 'V1', 'P1']) expect(await code(t.query(api.ops.messages, { token: tok[u] }))).toBe('forbidden');

    const sub = { endpoint: 'https://push.example.test/abc', p256dh: 'BKey', auth: 'secret' };
    expect(await code(t.mutation(api.push.subscribe, { token: tok.H1, ...sub, endpoint: 'http://insecure.test/x' }))).toBe('bad_request');
    await t.mutation(api.push.subscribe, { token: tok.H1, ...sub });
    await t.mutation(api.push.subscribe, { token: tok.D1, ...sub, endpoint: 'https://push.example.test/desk' });
    const targets = async (audience: string) => (await t.query(internal.push.targets, { audience })).map((s) => s.endpoint.split('/').pop());
    await t.mutation(api.push.setAlerts, { token: tok.H1, alerts: 'on_duty' });
    expect(await targets('call')).toEqual([]); // off duty, so not alerted for a routine call...
    expect(await targets('escalation')).toEqual(['desk', 'abc']); // ...but an unanswered call reaches everyone
    await t.mutation(api.members.setDuty, { token: tok.H1, id: ids.H1, on_duty: true });
    expect(await targets('call')).toEqual(['abc']);
    expect(await targets('desk')).toEqual(['desk']);
    expect(await code(t.mutation(api.members.setDuty, { token: tok.B1, id: ids.B1, on_duty: true }))).toBe('bad_request');
    await t.mutation(api.members.setDuty, { token: tok.BH1, id: ids.BH1, on_duty: true }); // one person, two hats
  });

  test("stock: service manages, crews record usage, every change is a recorded movement; fleet problems", async () => {
    const { t, tok } = await world();
    const veh = (await t.mutation(api.ops.saveVehicle, { token: tok.V1, call_sign: 'Bus 9' })).id;
    const loc = (await t.mutation(api.ops.addStockLocation, { token: tok.V1, name: 'Bus 9 cabinet', vehicle_id: veh })).id;
    const item = (await t.mutation(api.ops.saveStockItem, { token: tok.V1, name: 'Adult BVM', category: 'Airway' })).id;
    expect(await code(t.mutation(api.ops.saveStockItem, { token: tok.H1, name: 'Nope' }))).toBe('forbidden');
    const mv = (who: string, b: object) => t.mutation(api.ops.moveStock, { token: tok[who], item_id: item, location_id: loc, reason: 'used', ...b });
    expect((await mv('V1', { delta: 6, reason: 'restock', min_qty: 4, expires_on: '2027-06-30' })).qty).toBe(6);
    expect(await code(mv('H1', { delta: 2, reason: 'restock' }))).toBe('bad_request');
    expect((await mv('H1', { delta: -3, note: 'call 26-000001' })).qty).toBe(3);
    expect(await code(mv('H1', { delta: -9 }))).toBe('bad_request');
    expect((await mv('V1', { set_qty: 5, reason: 'count' })).qty).toBe(5);
    expect((await t.query(api.ops.stockMoves, { token: tok.V1 })).moves.map((m) => m.delta).sort()).toEqual([-3, 2, 6]);
    expect((await t.query(api.ops.stock, { token: tok.H1 })).levels[0]).toMatchObject({ qty: 5, min_qty: 4, expires_on: '2027-06-30' });
    await t.mutation(api.ops.addVehicleLog, { token: tok.H1, vehicle_id: veh, kind: 'issue', notes: 'Rear door latch sticks' });
    const fleet = await t.query(api.ops.fleet, { token: tok.B1 });
    expect(fleet.vehicles[0].open_issues).toBe(1);
    expect(await code(t.mutation(api.ops.resolveVehicleLog, { token: tok.H1, id: fleet.logs[0].id }))).toBe('forbidden');
    await t.mutation(api.ops.resolveVehicleLog, { token: tok.V1, id: fleet.logs[0].id });
    expect((await t.query(api.ops.fleet, { token: tok.B1 })).vehicles[0].open_issues).toBe(0);
  });

  test("certificates and CME hours", async () => {
    const { t, ids, tok } = await world();
    const cred = { member_id: ids.H1, kind: 'EVOC / CEVO (driver)', number: 'E-1', expires_on: '2026-01-01' };
    expect(await code(t.mutation(api.ops.addCredential, { token: tok.H1, ...cred }))).toBe('forbidden');
    await t.mutation(api.ops.addCredential, { token: tok.S1, ...cred });
    expect((await t.query(api.ops.credentials, { token: tok.H1, member_id: ids.H1 })).credentials).toHaveLength(1);
    expect(await code(t.query(api.ops.credentials, { token: tok.H1, member_id: ids.S1 }))).toBe('forbidden');
    expect((await t.query(api.stats.compliance, { token: tok.B1 })).credentials[0].unit_number).toBe('H1');
  });

  test("CME: only verified hours in the cycle count; review, requirements, classes", async () => {
    const { t, ids, tok } = await world();
    const today = new Date().toISOString().slice(0, 10), monthsAgo = (n: number) => new Date(Date.now() - n * 30.5 * 86_400_000).toISOString().slice(0, 10);
    await t.run((ctx) => ctx.db.patch(ids.H1, { cert_expires: new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10) }));
    const rec = { topic: 'Airway management refresher', category: 'Airway / respiratory', hours: 2.5 };
    await t.mutation(api.cme.addRecord, { token: tok.H1, ...rec, completed_on: monthsAgo(1) });
    await t.mutation(api.cme.addRecord, { token: tok.H1, ...rec, completed_on: monthsAgo(30), topic: 'Too old to count' }); // before this cycle
    expect(await code(t.mutation(api.cme.addRecord, { token: tok.H1, ...rec, completed_on: today, member_id: ids.S1 }))).toBe('forbidden');
    expect(await code(t.query(api.cme.mine, { token: tok.H1, member_id: ids.H2 }))).toBe('forbidden');
    expect(await code(t.query(api.cme.roster, { token: tok.H1 }))).toBe('forbidden');
    let mine = await t.query(api.cme.mine, { token: tok.H1 });
    expect(mine.standing).toMatchObject({ required: 40, verified: 0, pending: 2.5, remaining: 40, status: 'in_progress' }); // EMT default; unverified hours do not count
    const [fresh, old] = [mine.records.find((r) => r.in_cycle)!, mine.records.find((r) => !r.in_cycle)!];
    expect(await code(t.mutation(api.cme.review, { token: tok.S1, id: old.id, approve: false }))).toBe('bad_request'); // a rejection needs a reason
    await t.mutation(api.cme.review, { token: tok.S1, id: old.id, approve: false, note: 'No certificate attached' });
    await t.mutation(api.cme.review, { token: tok.S1, id: fresh.id, approve: true });
    expect(await code(t.mutation(api.cme.review, { token: tok.S1, id: fresh.id, approve: true }))).toBe('bad_request');
    expect(await code(t.mutation(api.cme.removeRecord, { token: tok.H1, id: fresh.id }))).toBe('bad_request'); // verified entries are locked to the member
    // Requirements: only supervisors and admins; category minimums are tracked separately.
    const req = { cert_level: 'EMT', cycle_months: 24, total_hours: 6, categories: [{ k: 'Trauma', n: 2 }] };
    expect(await code(t.mutation(api.cme.setRequirement, { token: tok.B1, ...req }))).toBe('forbidden');
    expect(await code(t.mutation(api.cme.setRequirement, { token: tok.S1, ...req, categories: [{ k: 'Trauma', n: 9 }] }))).toBe('bad_request');
    await t.mutation(api.cme.setRequirement, { token: tok.S1, ...req });
    // A class: sign-up, capacity, attendance. Present = verified hours; absent = nothing.
    const cls = { starts_at: Date.now() - 3600_000, topic: 'Bleeding control', category: 'Trauma', hours: 3.5, capacity: 1 };
    expect(await code(t.mutation(api.cme.saveClass, { token: tok.H1, ...cls }))).toBe('forbidden');
    const { id: class_id } = await t.mutation(api.cme.saveClass, { token: tok.S1, ...cls });
    await t.mutation(api.cme.signUp, { token: tok.H1, class_id, on: true });
    expect(await code(t.mutation(api.cme.signUp, { token: tok.H2, class_id, on: true }))).toBe('bad_request'); // full
    await t.mutation(api.cme.signUp, { token: tok.S1, class_id, on: true, member_id: ids.H2 });                    // a supervisor may overbook
    expect(await code(t.mutation(api.cme.completeClass, { token: tok.H1, class_id, attended: [ids.H1] }))).toBe('forbidden');
    expect(await t.mutation(api.cme.completeClass, { token: tok.S1, class_id, attended: [ids.H1, ids.H3] })).toEqual({ credited: 2 }); // H3 walked in, H2 did not show
    expect(await code(t.mutation(api.cme.completeClass, { token: tok.S1, class_id, attended: [ids.H2] }))).toBe('bad_request');
    expect(await code(t.mutation(api.cme.signUp, { token: tok.H2, class_id, on: false }))).toBe('bad_request');
    mine = await t.query(api.cme.mine, { token: tok.H1 });
    expect(mine.standing).toMatchObject({ required: 6, verified: 6, pending: 0, remaining: 0, status: 'complete', categories: [{ k: 'Trauma', required: 2, verified: 3.5 }] });
    const roster = await t.query(api.cme.roster, { token: tok.B1 });
    const row = (u: string) => roster.members.find((m) => m.unit_number === u)!;
    expect(row('H1').status).toBe('complete');
    expect(row('H2')).toMatchObject({ verified: 0, remaining: 6 });
    expect(row('H3')).toMatchObject({ verified: 3.5, remaining: 2.5 });
    expect(roster.queue).toHaveLength(0);
    expect((await t.query(api.cme.classes, { token: tok.H2 })).classes[0]).toMatchObject({ status: 'completed', mine: true, attended: false, people: [] });
    // An overdue member is flagged.
    await t.run((ctx) => ctx.db.patch(ids.H2, { cert_expires: monthsAgo(1) }));
    expect((await t.query(api.cme.mine, { token: tok.H2 })).standing.status).toBe('overdue');

  });
});
