// The single door into the backend. Every public function calls guard() (or guardAction()) first;
// tests/guard.test.ts fails the build if one does not. Access is denied unless a role is explicitly listed.
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { POLICY_VERSION, type Role } from "../../shared";
import { sha256Hex } from "./crypto";
import { EMERGENCY_ACCESS, SESSION_IDLE, VIEW_GRANT } from "./limits";

export type Gate = 'password_change' | 'policy_ack' | 'totp_setup' | null;
export type Me = {
  id: Id<"members">; unit_number: string; first_name: string; last_name: string; roles: Role[]; cert_level: string;
  must_change_password: boolean; totp_enabled: boolean; on_duty: boolean; gate: Gate;
};
export type Guarded = { me: Me; session: Doc<"sessions"> };

export function fail(code: string, message: string): never {
  throw new ConvexError({ code, message });
}
export function bad(message: string): never { return fail('bad_request', message); }
export function forbidden(): never { return fail('forbidden', 'You do not have permission to do that'); }
export function notFound(): never { return fail('not_found', 'Not found'); }

export const has = (me: Me, ...roles: Role[]) => roles.some((r) => me.roles.includes(r));
export const isStaff = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher');
export const isReviewer = (me: Me) => has(me, 'admin', 'supervisor');
export const seesCalls = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher', 'member');

const require2fa = () => (process.env.REQUIRE_2FA_ROLES ?? 'admin,supervisor,privacy').split(',').map((r) => r.trim()).filter(Boolean);
export function toMe(m: Doc<"members">): Me {
  const gate: Gate = m.must_change_password ? 'password_change'
    : m.policy_ack_version < POLICY_VERSION ? 'policy_ack'
    : !m.totp_enabled && m.roles.some((r) => require2fa().includes(r)) ? 'totp_setup' : null;
  return {
    id: m._id, unit_number: m.unit_number, first_name: m.first_name, last_name: m.last_name, roles: m.roles, cert_level: m.cert_level,
    must_change_password: m.must_change_password, totp_enabled: m.totp_enabled, on_duty: m.on_duty, gate,
  };
}
const GATE_MSG = {
  password_change: 'Password change required', policy_ack: 'Confidentiality agreement must be accepted',
  totp_setup: 'Your role requires two-step verification - set it up to continue',
};

type Opts = { roles?: Role[]; allowGated?: boolean };

/**
 * Validates the session token, the idle and absolute timeouts, that the member is still active, the onboarding
 * gates and (if given) the role list. Because it reads the session document, deleting that document
 * (sign-out, timeout sweep, deactivation, role change) immediately re-runs and fails every live subscription.
 */
export async function guard(ctx: QueryCtx | MutationCtx, token: string, opts: Opts = {}): Promise<Guarded> {
  const unauth = () => fail('unauthenticated', 'Session expired - please sign in again');
  if (!token || token.length > 200) unauth();
  const hash = await sha256Hex(token);
  const session = await ctx.db.query("sessions").withIndex("by_hash", (q) => q.eq("token_hash", hash)).unique();
  const now = Date.now();
  if (!session || session.expires_at <= now || session.last_seen <= now - SESSION_IDLE) unauth();
  const member = await ctx.db.get(session!.member_id);
  if (!member || !member.active) unauth();
  const me = toMe(member!);
  if (me.gate && !opts.allowGated) fail(`${me.gate}_required`, GATE_MSG[me.gate]);
  if (opts.roles && !has(me, ...opts.roles)) forbidden();
  return { me, session: session! };
}

/** Same checks for actions (which cannot read the database directly). */
export async function guardAction(ctx: ActionCtx, token: string, opts: Opts = {}): Promise<Guarded> {
  return await ctx.runQuery(internal.auth.resolve, { token, roles: opts.roles, allowGated: opts.allowGated });
}

/** Append-only audit trail. No function in the codebase updates or deletes audit entries; seals make tampering evident. */
export async function audit(
  ctx: MutationCtx, who: { id?: Id<"members">; unit_number?: string } | null, action: string, entity?: string, entity_id?: string, detail?: object,
) {
  await ctx.db.insert("audit_log", {
    at: Date.now(), member_id: who?.id, unit_number: who?.unit_number, action, entity, entity_id, detail: detail ? JSON.stringify(detail).slice(0, 2000) : undefined,
  });
}

// ---- Audited record access. Mutations issue a grant (and write the audit entry); detail queries demand it.
export async function issueGrant(ctx: MutationCtx, g: Guarded, entity: 'call' | 'pcr', entity_id: string, emergency: boolean) {
  const old = await ctx.db.query("view_grants").withIndex("by_session_entity", (q) => q.eq("session_id", g.session._id).eq("entity", entity).eq("entity_id", entity_id)).take(5);
  for (const o of old) await ctx.db.delete(o._id);
  await ctx.db.insert("view_grants", { session_id: g.session._id, entity, entity_id, expires_at: Date.now() + VIEW_GRANT, emergency });
  await audit(ctx, g.me, `${entity}.view${emergency ? '.emergency' : ''}`, entity, entity_id);
}
export async function requireGrant(ctx: QueryCtx, g: Guarded, entity: 'call' | 'pcr', entity_id: string) {
  const grant = await ctx.db.query("view_grants").withIndex("by_session_entity", (q) => q.eq("session_id", g.session._id).eq("entity", entity).eq("entity_id", entity_id)).first();
  if (!grant || grant.expires_at <= Date.now()) fail('needs_open', 'Open the record first');
  return grant!;
}
export async function hasEmergencyAccess(ctx: QueryCtx | MutationCtx, me: Me, entity: 'call' | 'pcr', entity_id: string) {
  const rows = await ctx.db.query("emergency_access").withIndex("by_member_entity", (q) => q.eq("member_id", me.id).eq("entity", entity).eq("entity_id", entity_id)).order("desc").take(3);
  return rows.some((r) => r.expires_at > Date.now());
}
export { EMERGENCY_ACCESS };

// ---- Organisation-local calendar helpers (statistics are bucketed by local day and hour)
const tz = () => process.env.ORG_TZ ?? 'America/New_York';
export function orgParts(ts: number): { day: string; month: string; hour: number; year2: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  const day = `${p.year}-${p.month}-${p.day}`;
  return { day, month: day.slice(0, 7), hour: Number(p.hour) % 24, year2: p.year.slice(2) };
}
export const orgName = () => process.env.ORG_NAME ?? 'Hatzolah';
