import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { POLICY_VERSION } from "../shared";
import { audit, bad, fail, guard, guardAction, orgName, toMe } from "./lib/access";
import { decrypt, encrypt, newTotpSecret, randomToken, sha256Hex, verifyTotp } from "./lib/crypto";
import { LOGIN_LOCK, LOGIN_MAX_FAILS, MIN, SESSION_IDLE, SESSION_MAX, SESSION_TOUCH } from "./lib/limits";
import { roleV } from "./schema";


export async function revokeSessions(ctx: MutationCtx, member_id: Id<"members">, except?: Id<"sessions">) {
  let n = 0;
  for (const s of await ctx.db.query("sessions").withIndex("by_member", (q) => q.eq("member_id", member_id)).take(100))
    if (s._id !== except) { await ctx.db.delete(s._id); n++; }
  return n;
}

export const resolve = internalQuery({
  args: { token: v.string(), roles: v.optional(v.array(roleV)), allowGated: v.optional(v.boolean()) },
  handler: (ctx, a) => guard(ctx, a.token, { roles: a.roles, allowGated: a.allowGated }),
});

export const loginRecord = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    // Exactly one active member may hold an email (members.ts enforces it); anything else is treated as "not on the roster".
    const rows = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).take(2);
    const m = rows.length === 1 && rows[0].active ? rows[0] : null;
    const t = m && await ctx.db.query("login_throttle").withIndex("by_unit_key", (q) => q.eq("unit_key", m.unit_key)).unique();
    return {
      locked: !!t && t.locked_until > Date.now(),
      member: m ? { id: m._id, unit_key: m.unit_key, totp_enabled: m.totp_enabled, totp_secret_enc: m.totp_secret_enc, totp_last_step: m.totp_last_step } : null,
    };
  },
});

// Wrong authenticator codes are counted per member and lock that member's sign-in. (Password guessing is the sign-in service's job.)
export const loginFail = internalMutation({
  args: { unit_key: v.string(), member_id: v.optional(v.id("members")), reason: v.string() },
  handler: async (ctx, a) => {
    const now = Date.now();
    const t = await ctx.db.query("login_throttle").withIndex("by_unit_key", (q) => q.eq("unit_key", a.unit_key)).unique();
    const fails = t && t.window_start > now - LOGIN_LOCK ? t.fails + 1 : 1;
    const locked = fails >= LOGIN_MAX_FAILS;
    const row = { unit_key: a.unit_key, fails: locked ? 0 : fails, window_start: fails === 1 ? now : t!.window_start, locked_until: locked ? now + LOGIN_LOCK : 0 };
    if (t) await ctx.db.replace(t._id, row); else await ctx.db.insert("login_throttle", row);
    await audit(ctx, { id: a.member_id, unit_number: a.unit_key.slice(0, 20) }, 'login.failed', 'member', a.member_id, { reason: a.reason, locked });
  },
});

export const loginOk = internalMutation({
  args: { member_id: v.id("members"), unit_key: v.string(), token_hash: v.string(), user_agent: v.string(), totp_step: v.number() },
  handler: async (ctx, a) => {
    const now = Date.now();
    const m = await ctx.db.get(a.member_id);
    const t = await ctx.db.query("login_throttle").withIndex("by_unit_key", (q) => q.eq("unit_key", a.unit_key)).unique();
    // Re-checked inside the transaction: a lock or deactivation that landed while the password was being verified still wins.
    if (!m || !m.active || (t && t.locked_until > now)) fail('not_on_roster', 'This account cannot sign in. Ask an administrator.');
    if (a.totp_step && a.totp_step <= m!.totp_last_step) fail('invalid_totp', 'That code was already used - wait for the next one');
    if (t) await ctx.db.delete(t._id);
    const previous = m!.last_login_at ?? null;
    await ctx.db.patch(m!._id, { last_login_at: now, ...(a.totp_step ? { totp_last_step: a.totp_step } : {}) });
    await ctx.db.insert("sessions", { token_hash: a.token_hash, member_id: m!._id, created_at: now, last_seen: now, expires_at: now + SESSION_MAX, user_agent: a.user_agent.slice(0, 300) });
    await audit(ctx, { id: m!._id, unit_number: m!.unit_number }, 'login.ok', 'member', m!._id);
    return { me: toMe({ ...m!, last_login_at: now }), lastLogin: previous };
  },
});

// PUBLIC (the only function reachable without a session). Clerk proves who the person is (password, email verification,
// lockout); this function decides whether that person is on the roster and opens the app's own session. Everything
// after this point - timeouts, instant revocation, record grants, audit - runs on that session, not on Clerk's.
export const login = action({
  args: { totp: v.optional(v.string()), user_agent: v.optional(v.string()) },
  handler: async (ctx, a): Promise<any> => {
    const who = await ctx.auth.getUserIdentity();
    if (!who) fail('unauthenticated', 'Sign in first');
    const email = (who!.email ?? '').trim().toLowerCase();
    if (!email || who!.emailVerified !== true) fail('email_unverified', 'Verify your email address before signing in');
    // A Clerk sign-in older than the longest session we allow cannot open a new session: sign in again.
    // ponytail: enforced only when the "last_sign_in_at" claim is present in the Clerk "convex" JWT template.
    const raw = Number(who!.last_sign_in_at) || 0, signedInAt = raw && raw < 1e12 ? raw * 1000 : raw; // Clerk sends seconds here
    if (signedInAt && Date.now() - signedInAt > SESSION_MAX) fail('unauthenticated', 'Your sign-in is too old - please sign in again');
    const rec = await ctx.runQuery(internal.auth.loginRecord, { email });
    if (!rec.member) {
      await ctx.runMutation(internal.auth.loginFail, { unit_key: `?${email}`.slice(0, 200), reason: 'not_on_roster' });
      fail('not_on_roster', 'This email address is not on the roster. Ask an administrator to add it to your member record.');
    }
    const m = rec.member!;
    if (rec.locked) fail('locked', `Too many failed attempts. Try again in ${LOGIN_LOCK / MIN} minutes or ask an administrator to reset the account.`);
    let totp_step = 0;
    if (m.totp_enabled) {
      if (!a.totp) fail('totp_required', 'Enter the 6-digit code from your authenticator app');
      totp_step = await verifyTotp(await decrypt(m.totp_secret_enc!, m.id), a.totp!, m.totp_last_step, Date.now());
      if (!totp_step) {
        await ctx.runMutation(internal.auth.loginFail, { unit_key: m.unit_key, member_id: m.id, reason: 'bad_totp' });
        fail('invalid_totp', 'Incorrect authenticator code');
      }
    }
    const token = randomToken();
    const out = await ctx.runMutation(internal.auth.loginOk, { member_id: m.id, unit_key: m.unit_key, token_hash: await sha256Hex(token), user_agent: a.user_agent ?? '', totp_step });
    return { token, ...out, org: orgName(), idleMinutes: SESSION_IDLE / MIN };
  },
});

export const me = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    return { me: g.me, org: orgName(), idleMinutes: SESSION_IDLE / MIN };
  },
});

/** Client heartbeat, sent only while a person is actually using the app. Background subscriptions never extend a session. */
export const touch = mutation({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    if (Date.now() - g.session.last_seen > SESSION_TOUCH / 2) await ctx.db.patch(g.session._id, { last_seen: Date.now() });
    return null;
  },
});

/** Link check. A mutation (never served from a cache), so an answer proves the round trip to the server works right now. */
export const ping = mutation({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    await guard(ctx, a.token, { allowGated: true });
    return { now: Date.now() };
  },
});

export const logout = mutation({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    await ctx.db.delete(g.session._id);
    await audit(ctx, g.me, 'logout');
    return null;
  },
});

export const policyAck = mutation({
  args: { token: v.string(), name: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    const name = a.name.trim();
    if (name.length < 3 || name.length > 120) bad('Type your full name to sign');
    await ctx.db.patch(g.me.id, { policy_ack_version: POLICY_VERSION, policy_ack_at: Date.now() });
    await audit(ctx, g.me, 'policy.acknowledged', 'member', g.me.id, { version: POLICY_VERSION, signed_as: name });
    return null;
  },
});

// ---- Two-step verification
export const storeTotp = internalMutation({
  args: { member_id: v.id("members"), enc: v.string() },
  handler: async (ctx, a) => {
    if ((await ctx.db.get(a.member_id))!.totp_enabled) bad('Two-step verification is already on');
    await ctx.db.patch(a.member_id, { totp_secret_enc: a.enc });
  },
});
export const totpSetup = action({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guardAction(ctx, a.token, { allowGated: true });
    const secret = newTotpSecret(); // generated in an action: real randomness, never the deterministic mutation runtime
    await ctx.runMutation(internal.auth.storeTotp, { member_id: g.me.id, enc: await encrypt(secret, g.me.id) });
    const label = encodeURIComponent(`${orgName()}:${g.me.unit_number}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(orgName())}` };
  },
});
export const totpEnable = mutation({
  args: { token: v.string(), code: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    const m = (await ctx.db.get(g.me.id))!;
    if (m.totp_enabled || !m.totp_secret_enc) bad('Start setup first');
    const step = await verifyTotp(await decrypt(m.totp_secret_enc!, m._id), a.code.slice(0, 10), 0, Date.now());
    if (!step) fail('invalid_totp', 'That code is not correct - check the time on your phone and try again');
    await ctx.db.patch(m._id, { totp_enabled: true, totp_last_step: step });
    await audit(ctx, g.me, 'totp.enabled', 'member', m._id);
    return null;
  },
});
export const totpDisable = mutation({
  args: { token: v.string(), code: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    const m = (await ctx.db.get(g.me.id))!;
    if (!m.totp_enabled || !m.totp_secret_enc) bad('Two-step verification is not on');
    // Turning it off takes a fresh code: a borrowed, unlocked screen is not enough.
    const step = await verifyTotp(await decrypt(m.totp_secret_enc!, m._id), a.code.slice(0, 10), m.totp_last_step, Date.now());
    if (!step) fail('invalid_totp', 'Incorrect authenticator code');
    await ctx.db.patch(m._id, { totp_enabled: false, totp_secret_enc: undefined, totp_last_step: 0 });
    await audit(ctx, g.me, 'totp.disabled', 'member', m._id);
    return null;
  },
});

// ---- Own devices and sign-in history
export const security = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    const sessions = await ctx.db.query("sessions").withIndex("by_member", (q) => q.eq("member_id", g.me.id)).take(20);
    const log = await ctx.db.query("audit_log").withIndex("by_unit", (q) => q.eq("unit_number", g.me.unit_number)).order("desc").take(300);
    return {
      sessions: sessions.filter((s) => s.expires_at > Date.now()).map((s) => ({ created_at: s.created_at, last_seen: s.last_seen, user_agent: s.user_agent, current: s._id === g.session._id })),
      activity: log.filter((l) => l.action.startsWith('login.')).slice(0, 15).map((l) => ({ at: l.at, action: l.action })),
    };
  },
});
export const revokeOthers = mutation({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const g = await guard(ctx, a.token, { allowGated: true });
    const count = await revokeSessions(ctx, g.me.id, g.session._id);
    await audit(ctx, g.me, 'sessions.revoked', 'member', g.me.id, { count });
    return { revoked: count };
  },
});
