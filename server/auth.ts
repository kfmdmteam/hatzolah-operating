import type { FastifyInstance, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.ts';
import { decrypt, encrypt, hashPassword, newTotpSecret, randomToken, sha256, verifyPassword, verifyTotp } from './crypto.ts';
import { pool, q, q1, type Db } from './db.ts';

import { POLICY_VERSION, type Role } from '../shared.ts';
export type { Role };
type Gate = 'password_change' | 'policy_ack' | 'totp_setup' | null;
export type Me = {
  id: string; unit_number: string; first_name: string; last_name: string; roles: Role[]; gate: Gate;
  cert_level: string; must_change_password: boolean; totp_enabled: boolean; on_duty: boolean;
};

declare module 'fastify' {
  interface FastifyRequest { me: Me; sessionHash: string; csrf: string }
  interface FastifyContextConfig { public?: boolean; passive?: boolean }
}

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const bad = (msg: string, code = 'bad_request') => new HttpError(400, msg, code);
export const forbidden = () => new HttpError(403, 'You do not have permission to do that', 'forbidden');
export const notFound = () => new HttpError(404, 'Not found', 'not_found');

export function requireRole(req: FastifyRequest, ...roles: Role[]) {
  if (!has(req.me, ...roles)) throw forbidden();
}
export const has = (me: Me, ...roles: Role[]) => roles.some((r) => me.roles.includes(r));
export const isStaff = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher'); // run or oversee calls
export const isReviewer = (me: Me) => has(me, 'admin', 'supervisor'); // clinical review of PCRs
export const seesCalls = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher', 'member');

/** A member who documented an emergency reason has time-limited access to one record; the privacy officer reviews every use. */
export const hasEmergencyAccess = async (me: Me, entity: 'call' | 'pcr', id: string) =>
  !!(await q1('select 1 from emergency_access where member_id = $1 and entity = $2 and entity_id = $3 and expires_at > now() limit 1', [me.id, entity, id]));

// Things a person must finish before the rest of the system opens up, in order.
function gateFor(m: { must_change_password: boolean; policy_ack_version: number; totp_enabled: boolean; roles: Role[] }): Gate {
  if (m.must_change_password) return 'password_change';
  if (m.policy_ack_version < POLICY_VERSION) return 'policy_ack';
  if (!m.totp_enabled && m.roles.some((r) => config.require2faRoles.includes(r))) return 'totp_setup';
  return null;
}
const GATE_MSG = {
  password_change: 'Password change required', policy_ack: 'Confidentiality agreement must be accepted',
  totp_setup: 'Your role requires two-step verification - set it up to continue',
};

export async function audit(
  req: FastifyRequest | null, action: string, entity?: string, entityId?: string, detail?: object, db: Db = pool,
  actor?: { id?: string; unit_number?: string },
) {
  await db.query(
    'insert into audit_log (member_id, unit_number, action, entity, entity_id, ip, detail) values ($1,$2,$3,$4,$5,$6,$7)',
    [actor?.id ?? req?.me?.id ?? null, actor?.unit_number ?? req?.me?.unit_number ?? null, action, entity ?? null,
      entityId ?? null, req?.ip ?? null, detail ? JSON.stringify(detail) : null],
  );
}

const COOKIE = config.cookieSecure ? '__Host-ems_sid' : 'ems_sid';
const cookieOpts = { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: config.cookieSecure };
const MAX_FAILS = 5, LOCK_MIN = 15;
let dummyHash: Promise<string> | undefined; // equalises timing for unknown unit numbers

export const passwordSchema = z.string().min(12, 'Password must be at least 12 characters').max(200);

function safeEq(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const meCols = 'm.id, m.unit_number, m.first_name, m.last_name, m.roles, m.cert_level, m.must_change_password, m.totp_enabled, m.on_duty, m.policy_ack_version';
const toMe = ({ policy_ack_version, ...m }: any): Me => ({ ...m, gate: gateFor({ ...m, policy_ack_version }) });

export async function authPlugin(app: FastifyInstance) {
  app.decorateRequest('me', null as any);
  app.decorateRequest('sessionHash', '');
  app.decorateRequest('csrf', '');

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.routeOptions.config.public) return;
    const token = req.cookies[COOKIE];
    if (!token) throw new HttpError(401, 'Sign in required', 'unauthenticated');
    const hash = sha256(token);
    const row = await q1(
      `select s.csrf, s.last_seen, ${meCols} from sessions s join members m on m.id = s.member_id
        where s.token_hash = $1 and s.expires_at > now() and m.active
          and s.last_seen > now() - make_interval(mins => $2)`,
      [hash, config.sessionIdleMin],
    );
    if (!row) {
      reply.clearCookie(COOKIE, cookieOpts);
      throw new HttpError(401, 'Session expired - please sign in again', 'unauthenticated');
    }
    const { csrf, last_seen, ...me } = row;
    req.me = toMe(me);
    req.sessionHash = hash;
    req.csrf = csrf;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !safeEq(String(req.headers['x-csrf-token'] ?? ''), csrf))
      throw new HttpError(403, 'Invalid request token - reload the page', 'csrf');
    if (req.me.gate && !req.url.startsWith('/api/auth/'))
      throw new HttpError(403, GATE_MSG[req.me.gate], `${req.me.gate}_required`);
    // Background streams (passive) never extend the idle timer.
    if (!req.routeOptions.config.passive && Date.now() - new Date(last_seen).getTime() > 30_000)
      await q('update sessions set last_seen = now() where token_hash = $1', [hash]);
  });

  app.post('/api/auth/login', { config: { public: true, rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({
      unit: z.string().trim().min(1).max(20), password: z.string().min(1).max(200), totp: z.string().trim().max(10).optional(),
    }).parse(req.body);
    const invalid = new HttpError(401, 'Incorrect unit number or password', 'invalid_credentials');
    const m = await q1('select * from members where upper(unit_number) = upper($1) and active', [body.unit]);
    if (!m) {
      await verifyPassword(body.password, await (dummyHash ??= hashPassword(randomToken())));
      await audit(req, 'login.failed', 'member', undefined, { unit: body.unit.slice(0, 20), reason: 'unknown_unit' });
      throw invalid;
    }
    const actor = { id: m.id, unit_number: m.unit_number };
    if (m.locked_until && new Date(m.locked_until) > new Date())
      throw new HttpError(429, `Account locked after too many attempts. Try again in ${LOCK_MIN} minutes or ask an admin to reset it.`, 'locked');

    const fail = async (reason: string) => {
      const r = await q1(
        `update members set failed_logins = case when failed_logins + 1 >= $2 then 0 else failed_logins + 1 end,
                locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
          where id = $1 returning locked_until`, [m.id, MAX_FAILS, LOCK_MIN]);
      await audit(req, 'login.failed', 'member', m.id, { reason, locked: !!r?.locked_until && new Date(r.locked_until) > new Date() }, pool, actor);
    };
    if (!(await verifyPassword(body.password, m.password_hash))) { await fail('bad_password'); throw invalid; }
    if (m.totp_enabled) {
      if (!body.totp) throw new HttpError(401, 'Enter the 6-digit code from your authenticator app', 'totp_required');
      const step = verifyTotp(decrypt(m.totp_secret_enc, m.id), body.totp, Number(m.totp_last_step));
      if (!step) { await fail('bad_totp'); throw new HttpError(401, 'Incorrect authenticator code', 'invalid_totp'); }
      await q('update members set totp_last_step = $2 where id = $1', [m.id, step]);
    }
    await q('update members set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1', [m.id]);
    const token = randomToken(), csrf = randomToken(24);
    await q(
      `insert into sessions (token_hash, member_id, csrf, expires_at, ip, user_agent)
       values ($1,$2,$3, now() + make_interval(hours => $4), $5, $6)`,
      [sha256(token), m.id, csrf, config.sessionMaxHours, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300)],
    );
    await audit(req, 'login.ok', 'member', m.id, undefined, pool, actor);
    reply.setCookie(COOKIE, token, cookieOpts);
    const me = toMe(await q1(`select ${meCols} from members m where id = $1`, [m.id]));
    return { me, csrf, lastLogin: m.last_login_at, org: config.orgName, idleMinutes: config.sessionIdleMin };
  });

  app.get('/api/auth/me', async (req) => ({ me: req.me, csrf: req.csrf, org: config.orgName, idleMinutes: config.sessionIdleMin }));

  app.post('/api/auth/logout', async (req, reply) => {
    await q('delete from sessions where token_hash = $1', [req.sessionHash]);
    await audit(req, 'logout');
    reply.clearCookie(COOKIE, cookieOpts);
    return { ok: true };
  });

  app.post('/api/auth/password', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const body = z.object({ current: z.string().max(200), next: passwordSchema }).parse(req.body);
    const m = await q1('select password_hash from members where id = $1', [req.me.id]);
    if (!(await verifyPassword(body.current, m.password_hash))) throw bad('Current password is incorrect', 'invalid_credentials');
    if (body.next === body.current) throw bad('New password must be different from the current one');
    if (body.next.toUpperCase().includes(req.me.unit_number.toUpperCase()) && req.me.unit_number.length >= 3)
      throw bad('Password must not contain your unit number');
    await q('update members set password_hash = $2, must_change_password = false where id = $1', [req.me.id, await hashPassword(body.next)]);
    await q('delete from sessions where member_id = $1 and token_hash <> $2', [req.me.id, req.sessionHash]);
    await audit(req, 'password.changed', 'member', req.me.id);
    return { ok: true };
  });

  app.post('/api/auth/policy-ack', async (req) => {
    const { name } = z.object({ name: z.string().trim().min(3).max(120) }).parse(req.body);
    await q('update members set policy_ack_version = $2, policy_ack_at = now() where id = $1', [req.me.id, POLICY_VERSION]);
    await audit(req, 'policy.acknowledged', 'member', req.me.id, { version: POLICY_VERSION, signed_as: name });
    return { ok: true };
  });

  // Own devices and recent sign-in activity, so people can spot misuse of their account.
  app.get('/api/auth/security', async (req) => ({
    sessions: (await q('select token_hash, created_at, last_seen, ip, user_agent from sessions where member_id = $1 and expires_at > now() order by last_seen desc', [req.me.id]))
      .map(({ token_hash, ...s }) => ({ ...s, current: token_hash === req.sessionHash })),
    activity: await q(`select at, action, ip from audit_log where member_id = $1 and action like 'login.%' order by id desc limit 15`, [req.me.id]),
  }));
  app.post('/api/auth/sessions/revoke-others', async (req) => {
    const r = await pool.query('delete from sessions where member_id = $1 and token_hash <> $2', [req.me.id, req.sessionHash]);
    await audit(req, 'sessions.revoked', 'member', req.me.id, { count: r.rowCount });
    return { revoked: r.rowCount };
  });

  // Two-step verification: setup stores a pending secret; it only takes effect once a code is confirmed.
  app.post('/api/auth/totp/setup', async (req) => {
    if (req.me.totp_enabled) throw bad('Two-step verification is already on');
    const secret = newTotpSecret();
    await q('update members set totp_secret_enc = $2 where id = $1', [req.me.id, encrypt(secret, req.me.id)]);
    const label = encodeURIComponent(`${config.orgName}:${req.me.unit_number}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(config.orgName)}` };
  });

  app.post('/api/auth/totp/enable', async (req) => {
    const { code } = z.object({ code: z.string().trim().min(6).max(10) }).parse(req.body);
    const m = await q1('select totp_secret_enc, totp_enabled from members where id = $1', [req.me.id]);
    if (m.totp_enabled || !m.totp_secret_enc) throw bad('Start setup first');
    const step = verifyTotp(decrypt(m.totp_secret_enc, req.me.id), code);
    if (!step) throw bad('That code is not correct - check the time on your phone and try again', 'invalid_totp');
    await q('update members set totp_enabled = true, totp_last_step = $2 where id = $1', [req.me.id, step]);
    await audit(req, 'totp.enabled', 'member', req.me.id);
    return { ok: true };
  });

  app.post('/api/auth/totp/disable', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { password } = z.object({ password: z.string().max(200) }).parse(req.body);
    const m = await q1('select password_hash from members where id = $1', [req.me.id]);
    if (!(await verifyPassword(password, m.password_hash))) throw bad('Password is incorrect', 'invalid_credentials');
    await q('update members set totp_enabled = false, totp_secret_enc = null, totp_last_step = 0 where id = $1', [req.me.id]);
    await audit(req, 'totp.disabled', 'member', req.me.id);
    return { ok: true };
  });
}

export const purgeSessions = () =>
  q(`delete from sessions where expires_at < now() or last_seen < now() - make_interval(mins => $1)`, [config.sessionIdleMin]);
