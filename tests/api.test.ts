// End-to-end API tests against a real Postgres database (TEST_DATABASE_URL, default local ems_test).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://ems:ems@localhost:5432/ems_test';
process.env.DATA_KEYS = `t1:${randomBytes(32).toString('base64')}`;
process.env.COOKIE_SECURE = 'false';
process.env.REQUIRE_2FA_ROLES = ''; // switched on inside the test that covers it

const { buildApp } = await import('../server/app.ts');
const { migrate, pool, q, q1 } = await import('../server/db.ts');
const { hashPassword, totpAt } = await import('../server/crypto.ts');
const { config } = await import('../server/config.ts');

let app: Awaited<ReturnType<typeof buildApp>>;
type Client = { cookie: string; csrf: string; me: any };
const PW = 'correct horse battery';

async function call(c: Client | null, method: string, url: string, body?: unknown) {
  const res = await app.inject({
    method: method as any, url, payload: body as any,
    headers: { ...(c ? { cookie: c.cookie, 'x-csrf-token': c.csrf } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  });
  let json: any; try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, res };
}
async function login(unit: string, password = PW, totp?: string) {
  const { status, json, res } = await call(null, 'POST', '/api/auth/login', { unit, password, totp });
  if (status !== 200) return { status, json } as any;
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  return { cookie, csrf: json.csrf, me: json.me, status } as Client & { status: number };
}
async function addMember(unit: string, role: string) {
  return (await q1(
    `insert into members (unit_number, first_name, last_name, roles, password_hash, must_change_password, policy_ack_version) values ($1,$1,'Test',$2,$3,false,1) returning id`,
    [unit, role.split('+'), await hashPassword(PW)])).id as string;
}

let admin: Client, disp: Client, sup: Client, m1: Client, m2: Client, board: Client, svc: Client, priv: Client, callId: string, pcrId: string, hospitalId: string;
const details = { address: '12 Secret Lane', apt: '3B', callback_phone: '555-0199', notes: 'door code 4711' };

before(async () => {
  await q('drop schema public cascade; create schema public');
  await migrate();
  app = await buildApp({ logger: false, rateLimit: false });
  for (const [u, r] of [['A1', 'admin'], ['D1', 'dispatcher'], ['S1', 'supervisor'], ['H1', 'member'], ['H2', 'member'], ['H3', 'member'], ['B1', 'board'], ['V1', 'service'], ['P1', 'privacy']])
    await addMember(u, r);
  [admin, disp, sup, m1, m2, board, svc, priv] = await Promise.all(['A1', 'D1', 'S1', 'H1', 'H2', 'B1', 'V1', 'P1'].map((u) => login(u)));
  hospitalId = (await call(admin, 'POST', '/api/hospitals', { name: 'Test General' })).json.id;
});
after(async () => { await app.close(); await pool.end(); });

test('requires authentication and a CSRF token', async () => {
  assert.equal((await call(null, 'GET', '/api/calls/active')).status, 401);
  assert.equal((await call({ ...disp, csrf: 'wrong' }, 'POST', '/api/calls', {})).status, 403);
  assert.equal((await call(null, 'GET', '/api/health')).status, 200);
});

test('login is case-insensitive on unit, rejects bad passwords, and locks after repeated failures', async () => {
  assert.equal((await login('h3')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await login('H3', 'wrong password!')).status, 401);
  assert.equal((await login('H3')).status, 429);
  assert.equal((await login('NOPE', 'whatever')).json.code, 'invalid_credentials');
  const id = (await q1(`update members set policy_ack_version = 0 where unit_number = 'H3' returning id`)).id;
  const reset = await call(admin, 'POST', `/api/members/${id}/reset-password`, {});
  const c = await login('H3', reset.json.temp_password);
  assert.equal(c.status, 200);
  // A temporary password only allows choosing a new one.
  assert.equal((await call(c, 'GET', '/api/calls/active')).json.code, 'password_change_required');
  assert.equal((await call(c, 'POST', '/api/auth/password', { current: reset.json.temp_password, next: 'short' })).status, 400);
  assert.equal((await call(c, 'POST', '/api/auth/password', { current: reset.json.temp_password, next: 'a much longer passphrase' })).status, 200);
  // ...then the confidentiality agreement must be signed before anything else opens.
  assert.equal((await call(c, 'GET', '/api/calls/active')).json.code, 'policy_ack_required');
  assert.equal((await call(c, 'POST', '/api/auth/policy-ack', { name: 'H3 Test' })).status, 200);
  assert.equal((await call(c, 'GET', '/api/calls/active')).status, 200);
});

test('two-step verification: enrol, require at login, reject replay', async () => {
  const c = await login('H3', 'a much longer passphrase');
  const { secret } = (await call(c, 'POST', '/api/auth/totp/setup')).json;
  const step = Math.floor(Date.now() / 30_000);
  assert.equal((await call(c, 'POST', '/api/auth/totp/enable', { code: '000000' })).status, 400);
  assert.equal((await call(c, 'POST', '/api/auth/totp/enable', { code: totpAt(secret, step) })).status, 200);
  assert.equal((await login('H3', 'a much longer passphrase')).json.code, 'totp_required');
  assert.equal((await login('H3', 'a much longer passphrase', totpAt(secret, step))).json.code, 'invalid_totp'); // already used
  assert.equal((await login('H3', 'a much longer passphrase', totpAt(secret, step + 1))).status, 200);
});

test('only dispatch staff create calls; details are encrypted at rest', async () => {
  assert.equal((await call(m1, 'POST', '/api/calls', { priority: 1, nature: 'Chest pain', zone: 'North', details })).status, 403);
  assert.equal((await call(disp, 'POST', '/api/calls', { priority: 9, nature: 'Chest pain', details })).status, 400);
  const r = await call(disp, 'POST', '/api/calls', { priority: 1, nature: 'Chest pain', zone: 'North', details });
  assert.equal(r.status, 200);
  assert.match(r.json.call_number, /^\d\d-\d{6}$/);
  callId = r.json.id;
  const raw = JSON.stringify(await q('select * from calls'));
  assert.ok(!raw.includes('Secret Lane') && !raw.includes('4711') && !raw.includes('555-0199'));
  const board = (await call(m1, 'GET', '/api/calls/active')).json.calls;
  assert.equal(board[0].details.address, '12 Secret Lane');
});

test('response workflow rolls responder progress up to the call', async () => {
  const status = async () => (await q1('select status, enroute_at, on_scene_at from calls where id = $1', [callId]));
  assert.equal((await status()).status, 'pending');
  assert.equal((await call(disp, 'POST', `/api/calls/${callId}/responders`, { member_id: m1.me.id })).status, 200);
  assert.equal((await status()).status, 'dispatched');
  assert.equal((await call(disp, 'POST', `/api/calls/${callId}/responders`, { member_id: m1.me.id })).status, 400); // duplicate
  assert.equal((await call(m2, 'POST', `/api/calls/${callId}/responders`, {})).status, 200); // self-respond
  assert.equal((await status()).status, 'enroute');
  // A member cannot move someone else's status; dispatch can.
  assert.equal((await call(m2, 'POST', `/api/calls/${callId}/responders/${m1.me.id}/status`, { status: 'on_scene' })).status, 403);
  assert.equal((await call(m1, 'POST', `/api/calls/${callId}/responders/${m1.me.id}/status`, { status: 'on_scene' })).status, 200);
  const s = await status();
  assert.equal(s.status, 'on_scene');
  assert.ok(s.enroute_at && s.on_scene_at);
  assert.equal((await call(m1, 'POST', `/api/calls/${callId}/notes`, { text: 'pt in rear bedroom' })).status, 200);
  assert.ok(!JSON.stringify(await q('select * from call_events')).includes('rear bedroom'));
  const members = (await call(disp, 'GET', '/api/members')).json.members;
  assert.equal(members.find((m: any) => m.unit_number === 'H1').busy, true);
  assert.equal((await call(m1, 'POST', `/api/calls/${callId}/close`, { cancel: true })).status, 403);
  assert.equal((await call(m1, 'POST', `/api/calls/${callId}/close`, { disposition: 'Transported', hospital_id: hospitalId })).status, 200);
  assert.equal((await status()).status, 'closed');
  assert.equal((await call(m1, 'POST', `/api/calls/${callId}/responders/${m1.me.id}/status`, { status: 'enroute' })).status, 400);
});

test('closed-call details are limited to the crew and staff', async () => {
  const h3 = await q1(`select id from members where unit_number = 'H3'`);
  await q('update members set totp_enabled = false where id = $1', [h3.id]);
  const outsider = await login('H3', 'a much longer passphrase');
  assert.equal((await call(outsider, 'GET', `/api/calls/${callId}`)).json.code, 'restricted');
  assert.equal((await call(outsider, 'GET', '/api/calls')).json.calls.length, 0);
  const mine = await call(m1, 'GET', `/api/calls/${callId}`);
  assert.equal(mine.json.call.details.apt, '3B');
  assert.equal(mine.json.events.find((e: any) => e.kind === 'note').note, 'pt in rear bedroom');
  assert.equal((await call(disp, 'GET', '/api/calls')).json.calls.length, 1);
});

test('PCR: draft, optimistic locking, completeness check, review, lock, addendum', async () => {
  assert.equal((await call(disp, 'POST', `/api/calls/${callId}/pcrs`)).status, 403); // dispatcher was not on the call
  pcrId = (await call(m1, 'POST', `/api/calls/${callId}/pcrs`)).json.id;
  const doc = (await call(m1, 'GET', `/api/pcrs/${pcrId}`)).json;
  assert.equal(doc.canEdit, true);
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/submit`)).status, 422);
  const data = {
    ...doc.data,
    patient: { ...doc.data.patient, first_name: 'Ploni', last_name: 'Almoni', age: 71, sex: 'M' },
    history: { ...doc.data.history, chief_complaint: 'Crushing chest pain' },
    assessment: { ...doc.data.assessment, impression: 'Chest pain - cardiac' },
    vitals: [{ time: '10:02', bp: '150/90', pulse: 96, resp: 18, spo2: 95 }],
    narrative: 'Found pt seated, alert, c/o substernal chest pain x 30 min. O2 applied, transported.',
    disposition: { ...doc.data.disposition, outcome: 'Transported', hospital_id: hospitalId },
    signatures: { ...doc.data.signatures, crew: 'H1 Test' },
  };
  assert.equal((await call(m2, 'PUT', `/api/pcrs/${pcrId}`, { version: 1, data })).status, 403); // crew can read, only author edits
  assert.equal((await call(m1, 'PUT', `/api/pcrs/${pcrId}`, { version: 1, data })).json.version, 2);
  assert.equal((await call(m1, 'PUT', `/api/pcrs/${pcrId}`, { version: 1, data })).status, 409); // stale tab
  const raw = JSON.stringify(await q('select * from pcrs'));
  assert.ok(!raw.includes('Almoni') && !raw.includes('Crushing') && !raw.includes('substernal'));
  assert.equal((await q1('select age_group, outcome from pcrs where id = $1', [pcrId])).age_group, '65-79');

  assert.equal((await call(disp, 'GET', `/api/pcrs/${pcrId}`)).status, 403);
  assert.equal((await call(m2, 'GET', `/api/pcrs/${pcrId}`)).json.data.patient.last_name, 'Almoni');
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/submit`)).status, 200);
  assert.equal((await call(m1, 'PUT', `/api/pcrs/${pcrId}`, { version: 2, data })).status, 403);
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/review`, { decision: 'approve' })).status, 403);
  assert.equal((await call(sup, 'POST', `/api/pcrs/${pcrId}/review`, { decision: 'return' })).status, 400); // needs a note
  assert.equal((await call(sup, 'POST', `/api/pcrs/${pcrId}/review`, { decision: 'return', note: 'Add second vitals' })).status, 200);
  assert.equal((await call(m1, 'GET', `/api/pcrs/${pcrId}`)).json.review_note, 'Add second vitals');
  assert.equal((await call(m1, 'PUT', `/api/pcrs/${pcrId}`, { version: 2, data })).status, 200);
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/submit`)).status, 200);
  assert.equal((await call(sup, 'POST', `/api/pcrs/${pcrId}/review`, { decision: 'approve' })).status, 200);
  // Locked for good - even direct SQL is refused by the database.
  await assert.rejects(q(`update pcrs set status = 'draft' where id = $1`, [pcrId]), /locked/);
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/addenda`, { text: 'Correction: BP was 150/95' })).status, 200);
  assert.equal((await call(sup, 'GET', `/api/pcrs/${pcrId}`)).json.addenda[0].text, 'Correction: BP was 150/95');
});

test('audit trail records PHI access and cannot be altered', async () => {
  const rows = (await call(admin, 'GET', `/api/audit?entity_id=${pcrId}`)).json.rows;
  const actions = rows.map((r: any) => r.action);
  for (const a of ['pcr.create', 'pcr.view', 'pcr.submit', 'pcr.approve']) assert.ok(actions.includes(a), a);
  assert.equal((await call(sup, 'GET', '/api/audit')).status, 403);
  await assert.rejects(q('delete from audit_log'), /append-only/);
  await assert.rejects(q(`update audit_log set action = 'x'`), /append-only/);
});

test('reports are staff-only and de-identified', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const range = `from=2020-01-01&to=${today.slice(0, 4)}-12-31`;
  assert.equal((await call(m1, 'GET', `/api/reports/summary?${range}`)).status, 403);
  const s = (await call(sup, 'GET', `/api/reports/summary?${range}`)).json;
  assert.equal(s.totals.calls, 1);
  assert.equal(s.byNature[0].label, 'Chest pain');
  assert.equal(s.times.measured, 1);
  assert.equal(s.outcomes[0].label, 'Transported');
  const mem = (await call(sup, 'GET', `/api/reports/members?${range}`)).json.members;
  assert.equal(mem.find((m: any) => m.unit_number === 'H1').calls, 1);
  assert.equal(mem.find((m: any) => m.unit_number === 'D1').calls, 0);
  const csv = (await call(sup, 'GET', `/api/reports/calls.csv?${range}`)).res.body;
  assert.ok(csv.includes('Chest pain') && csv.includes('H1 H2') && !csv.includes('Secret'));
  assert.equal((await call(sup, 'GET', '/api/reports/compliance')).status, 200);
});

test('member administration: roles, last-admin guard, deactivation ends sessions', async () => {
  const base = { first_name: 'New', last_name: 'Member', roles: ['member'], cert_level: 'EMT' };
  assert.equal((await call(sup, 'POST', '/api/members', { ...base, unit_number: 'H9' })).status, 403);
  const made = await call(admin, 'POST', '/api/members', { ...base, unit_number: 'H9' });
  assert.ok(made.json.temp_password.length >= 16);
  assert.equal((await call(admin, 'POST', '/api/members', { ...base, unit_number: 'h9' })).status, 400);
  assert.equal((await call(admin, 'PATCH', `/api/members/${admin.me.id}`, { ...base, unit_number: 'A1' })).status, 400);
  assert.equal((await call(m2, 'GET', '/api/members')).json.members[0].email, undefined);
  assert.equal((await call(admin, 'PATCH', `/api/members/${m2.me.id}`, { ...base, unit_number: 'H2', active: false })).status, 200);
  assert.equal((await call(m2, 'GET', '/api/calls/active')).status, 401);
  assert.equal((await login('H2')).status, 401);
});

test('roles: board sees statistics but no patient data; service manages fleet and stock only', async () => {
  const range = 'from=2020-01-01&to=2099-01-01';
  assert.equal((await call(board, 'GET', `/api/reports/summary?${range}`)).status, 200);
  assert.equal((await call(board, 'GET', '/api/reports/compliance')).status, 200);
  assert.deepEqual((await call(board, 'GET', '/api/calls/active')).json.calls, []);
  for (const c of [board, svc, priv]) {
    assert.equal((await call(c, 'GET', `/api/calls/${callId}`)).status, 403);
    assert.equal((await call(c, 'GET', `/api/pcrs/${pcrId}`)).status, 403);
    assert.equal((await call(c, 'POST', '/api/emergency-access', { entity: 'pcr', entity_id: pcrId, reason: 'I would like to see this record' })).status, 403);
    assert.equal((await call(c, 'GET', '/api/messages')).status, 403);
  }
  assert.equal((await call(svc, 'GET', `/api/reports/summary?${range}`)).status, 403);
  assert.equal((await call(svc, 'POST', `/api/calls/${callId}/responders`, {})).status, 400); // not a responding member
  assert.equal((await call(priv, 'GET', '/api/audit')).status, 200);
  assert.equal((await call(board, 'GET', '/api/audit')).status, 403);
  // one person, two hats
  const both = await addMember('BH1', 'board+member');
  const c = await login('BH1');
  assert.deepEqual(c.me.roles, ['board', 'member']);
  assert.equal((await call(c, 'GET', `/api/reports/summary?${range}`)).status, 200);
  assert.equal((await call(c, 'PUT', `/api/members/${both}/duty`, { on_duty: true })).status, 200);
  assert.equal((await call(board, 'PUT', `/api/members/${board.me.id}/duty`, { on_duty: true })).status, 400);
});

test('privileged roles are held at the door until two-step verification is on', async () => {
  config.require2faRoles = ['admin', 'supervisor', 'privacy'];
  try {
    assert.equal((await call(sup, 'GET', '/api/pcrs?scope=review')).json.code, 'totp_setup_required');
    assert.equal((await call(sup, 'GET', '/api/auth/me')).json.me.gate, 'totp_setup');
    assert.equal((await call(m1, 'GET', '/api/calls/active')).status, 200);
  } finally { config.require2faRoles = []; }
});

test('emergency access: documented reason, time-limited, audited, independently reviewed', async () => {
  assert.equal((await call(disp, 'GET', `/api/pcrs/${pcrId}`)).json.code, 'restricted');
  assert.equal((await call(disp, 'POST', '/api/emergency-access', { entity: 'pcr', entity_id: pcrId, reason: 'because' })).status, 400);
  assert.equal((await call(disp, 'POST', '/api/emergency-access', { entity: 'pcr', entity_id: pcrId, reason: 'ER physician called for the field vitals on this patient' })).status, 200);
  assert.equal((await call(disp, 'GET', `/api/pcrs/${pcrId}`)).status, 200);
  const actions = (await call(priv, 'GET', `/api/audit?entity_id=${pcrId}`)).json.rows.map((r: any) => r.action);
  assert.ok(actions.includes('emergency.access') && actions.includes('pcr.view.emergency'));
  const row = (await call(priv, 'GET', '/api/privacy/emergency')).json.rows[0];
  assert.equal(row.unit_number, 'D1');
  assert.equal((await call(sup, 'POST', `/api/privacy/emergency/${row.id}/review`, { note: 'ok' })).status, 403);
  assert.equal((await call(priv, 'POST', `/api/privacy/emergency/${row.id}/review`, { note: 'Confirmed with ER charge nurse; appropriate.' })).status, 200);
  await q(`update emergency_access set expires_at = now() - interval '1 minute'`);
  assert.equal((await call(disp, 'GET', `/api/pcrs/${pcrId}`)).status, 403);
  const rep = (await call(priv, 'GET', '/api/privacy/access-report?days=1')).json.rows.find((r: any) => r.unit_number === 'D1');
  assert.ok(rep.emergency >= 2 && rep.pcr_views >= 1);
});

test('disclosure accounting and incident log', async () => {
  const d = { disclosed_on: '2026-01-05', purpose: 'Legal process / subpoena', recipient: 'Smith & Jones LLP', description: 'Full PCR, certified copy' };
  assert.equal((await call(m1, 'POST', `/api/pcrs/${pcrId}/disclosures`, d)).status, 403);
  assert.equal((await call(priv, 'POST', `/api/pcrs/${pcrId}/disclosures`, d)).status, 200);
  assert.ok(!JSON.stringify(await q('select * from disclosures')).includes('Smith'));
  assert.equal((await call(priv, 'GET', `/api/privacy/disclosures?pcr_id=${pcrId}`)).json.rows[0].recipient, 'Smith & Jones LLP');
  await assert.rejects(q('delete from disclosures'), /append-only/);
  const inc = await call(m1, 'POST', '/api/incidents', { title: 'Lost phone', details: 'Phone with the app signed in was left in a taxi.' });
  assert.equal(inc.status, 200);
  assert.equal((await call(m1, 'GET', '/api/privacy/incidents')).status, 403);
  const upd = { status: 'closed', severity: 'medium', breach: null, resolution: '' };
  assert.equal((await call(priv, 'PATCH', `/api/privacy/incidents/${inc.json.id}`, upd)).status, 400);
  assert.equal((await call(priv, 'PATCH', `/api/privacy/incidents/${inc.json.id}`, { ...upd, breach: false, resolution: 'Sessions revoked, password reset; device was locked.' })).status, 200);
  assert.equal((await call(priv, 'GET', '/api/privacy/incidents')).json.rows[0].details, 'Phone with the app signed in was left in a taxi.');
  assert.ok((await call(priv, 'GET', '/api/privacy/workforce')).json.rows.find((r: any) => r.unit_number === 'H1').issues.length > 0);
});

test('dispatch console, ALS request, encrypted messaging', async () => {
  assert.equal((await call(m1, 'POST', '/api/dispatch/console', { on: true })).status, 403);
  assert.equal((await call(disp, 'POST', '/api/dispatch/console', { on: true })).status, 200);
  assert.equal((await call(m1, 'GET', '/api/calls/active')).json.console[0].unit_number, 'D1');
  const c = (await call(disp, 'POST', '/api/calls', { priority: 2, nature: 'Fall', zone: 'South', details: { address: '9 Hidden Ct' } })).json;
  assert.equal((await call(m1, 'POST', `/api/calls/${c.id}/requests`, { kind: 'ALS / paramedics' })).status, 403); // not on the call
  await call(m1, 'POST', `/api/calls/${c.id}/responders`, {});
  assert.equal((await call(m1, 'POST', `/api/calls/${c.id}/requests`, { kind: 'ALS / paramedics' })).status, 200);
  assert.ok((await q1('select als_requested_at from calls where id = $1', [c.id])).als_requested_at);
  await call(disp, 'POST', `/api/calls/${c.id}/close`, { cancel: true });
  assert.equal((await call(m1, 'POST', '/api/messages', { text: 'H1 available from 9 Hidden Ct', urgent: true })).status, 400);
  assert.equal((await call(m1, 'POST', '/api/messages', { text: 'H1 available from 9 Hidden Ct' })).status, 200);
  assert.equal((await call(disp, 'POST', '/api/messages', { text: 'All units: garage door code changed', urgent: true })).status, 200);
  assert.ok(!JSON.stringify(await q('select * from messages')).includes('Hidden'));
  assert.equal((await call(disp, 'GET', '/api/messages')).json.messages.length, 2);
});

test('phone alert subscriptions', async () => {
  const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: 'BKey', auth: 'secret' } };
  assert.equal((await call(m1, 'POST', '/api/push/subscribe', { ...sub, endpoint: 'http://insecure.test/x' })).status, 400);
  assert.equal((await call(m1, 'POST', '/api/push/subscribe', sub)).status, 200);
  assert.equal((await call(m1, 'GET', '/api/push')).json.devices, 1);
  assert.equal((await call(m1, 'PUT', '/api/push/alerts', { alerts: 'on_duty' })).status, 200);
  const { alertRecipients } = await import('../server/push.ts');
  assert.ok(!(await alertRecipients()).includes(m1.me.id)); // off duty, so not alerted
  await call(m1, 'PUT', `/api/members/${m1.me.id}/duty`, { on_duty: true });
  assert.ok((await alertRecipients()).includes(m1.me.id));
  assert.equal((await call(m1, 'POST', '/api/push/unsubscribe', { endpoint: sub.endpoint })).status, 200);
});

test('stock: service manages, crews record usage, every change is a recorded movement', async () => {
  const veh = (await call(svc, 'POST', '/api/vehicles', { call_sign: 'Bus 9' })).json.id;
  const loc = (await call(svc, 'POST', '/api/stock/locations', { name: 'Bus 9 cabinet', vehicle_id: veh })).json.id;
  const item = (await call(svc, 'POST', '/api/stock/items', { name: 'Adult BVM', category: 'Airway' })).json.id;
  assert.equal((await call(m1, 'POST', '/api/stock/items', { name: 'Nope' })).status, 403);
  const mv = (b: object, c = svc) => call(c, 'POST', '/api/stock/moves', { item_id: item, location_id: loc, ...b });
  assert.equal((await mv({ delta: 6, reason: 'restock', min_qty: 4, expires_on: '2027-06-30' })).json.qty, 6);
  assert.equal((await mv({ delta: 2, reason: 'restock' }, m1)).status, 400);
  assert.equal((await mv({ delta: -3, reason: 'used', note: 'call 26-000001' }, m1)).json.qty, 3);
  assert.equal((await mv({ delta: -9, reason: 'used' }, m1)).status, 400);
  assert.equal((await mv({ set_qty: 5, reason: 'count' })).json.qty, 5);
  const moves = (await call(svc, 'GET', `/api/stock/moves?item_id=${item}`)).json.moves;
  assert.deepEqual(moves.map((m: any) => m.delta), [2, -3, 6]);
  const level = (await call(m1, 'GET', '/api/stock')).json.levels[0];
  assert.deepEqual([level.qty, level.min_qty, level.expires_on], [5, 4, '2027-06-30']);
  assert.equal((await call(m1, 'POST', `/api/vehicles/${veh}/logs`, { kind: 'issue', notes: 'Rear door latch sticks' })).status, 200);
  const fleet = (await call(board, 'GET', '/api/fleet')).json;
  assert.equal(fleet.vehicles.find((v: any) => v.id === veh).open_issues, 1);
  assert.equal((await call(m1, 'POST', `/api/vehicle-logs/${fleet.logs[0].id}/resolve`)).status, 403);
  assert.equal((await call(svc, 'POST', `/api/vehicle-logs/${fleet.logs[0].id}/resolve`)).status, 200);
});

test('credentials and CME hours', async () => {
  const cred = { kind: 'EVOC / CEVO (driver)', number: 'E-1', expires_on: '2026-01-01' };
  assert.equal((await call(m1, 'POST', `/api/members/${m1.me.id}/credentials`, cred)).status, 403);
  assert.equal((await call(sup, 'POST', `/api/members/${m1.me.id}/credentials`, cred)).status, 200);
  assert.equal((await call(m1, 'GET', `/api/members/${m1.me.id}/credentials`)).json.credentials.length, 1);
  assert.equal((await call(m1, 'GET', `/api/members/${sup.me.id}/credentials`)).status, 403);
  assert.equal((await call(board, 'GET', '/api/reports/compliance')).json.credentials[0].unit_number, 'H1');
  const cme = { completed_on: '2026-03-01', topic: 'Airway management refresher', category: 'Airway / respiratory', hours: 2.5 };
  assert.equal((await call(m1, 'POST', '/api/cme', cme)).status, 200);
  assert.equal((await call(m1, 'POST', '/api/cme', { ...cme, member_id: sup.me.id })).status, 403);
  const rec = (await call(m1, 'GET', '/api/cme?from=2026-01-01')).json.records[0];
  assert.equal(rec.verifier, null);
  assert.equal((await call(sup, 'POST', `/api/cme/${rec.id}/verify`)).status, 200);
  assert.equal((await call(m1, 'DELETE', `/api/cme/${rec.id}`)).status, 400); // verified entries are locked to the member
  const t = (await call(board, 'GET', '/api/cme?from=2026-01-01')).json.totals.find((r: any) => r.unit_number === 'H1');
  assert.deepEqual([t.hours, t.verified], [2.5, 2.5]);
});

test('key rotation re-encrypts everything, including locked records', async () => {
  const { randomBytes } = await import('node:crypto');
  const old = config.primaryKeyId;
  config.dataKeys.set('t2', randomBytes(32));
  config.primaryKeyId = 't2';
  const { rotateKeys } = await import('../server/rotate-keys.ts');
  assert.ok((await rotateKeys()) > 5);
  assert.equal((await q1(`select count(*)::int as n from pcrs where data_enc not like 'v1.t2.%'`)).n, 0);
  config.dataKeys.delete(old); // the old key is no longer needed
  assert.equal((await call(sup, 'GET', `/api/pcrs/${pcrId}`)).json.data.patient.last_name, 'Almoni');
  assert.equal((await rotateKeys()), 0);
  await assert.rejects(q(`update pcrs set status = 'draft' where id = $1`, [pcrId]), /locked/);
});

test('idle sessions expire', async () => {
  await q(`update sessions set last_seen = now() - interval '31 minutes' where member_id = $1`, [m1.me.id]);
  assert.equal((await call(m1, 'GET', '/api/calls/active')).status, 401);
});
