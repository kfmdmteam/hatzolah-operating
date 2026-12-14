import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx } from "./_generated/server";
import { CERT_LEVELS, ROLES, type Role } from "../shared";
import { revokeSessions } from "./auth";
import { audit, bad, forbidden, guard, has, isStaff, notFound } from "./lib/access";
import { MAX_MEMBERS } from "./lib/limits";
import { roleV } from "./schema";

const dateV = v.optional(v.string());
const fieldsV = {
  unit_number: v.string(), first_name: v.string(), last_name: v.string(), phone: v.optional(v.string()), email: v.optional(v.string()),
  roles: v.array(roleV), cert_level: v.string(), cert_expires: dateV, cpr_expires: dateV, hipaa_training_on: dateV, active: v.optional(v.boolean()),
};
const isDate = (s?: string) => !s || /^\d{4}-\d{2}-\d{2}$/.test(s);
function clean(a: any) {
  const unit_number = a.unit_number.trim(), first_name = a.first_name.trim(), last_name = a.last_name.trim();
  if (!/^[A-Za-z0-9-]{1,20}$/.test(unit_number)) bad('Unit number may contain letters, digits and dashes only (up to 20)');
  if (!first_name || !last_name || first_name.length > 80 || last_name.length > 80) bad('First and last name are required');
  const roles = [...new Set(a.roles as Role[])].filter((r) => (ROLES as readonly string[]).includes(r));
  if (!roles.length) bad('Choose at least one role');
  if (!(CERT_LEVELS as readonly string[]).includes(a.cert_level)) bad('Unknown certification level');
  const email = (a.email ?? '').trim().toLowerCase(), phone = (a.phone ?? '').trim();
  if (!email) bad('Email is required: it is what the member signs in with');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200 || phone.length > 40) bad('Check the phone and email');
  for (const d of [a.cert_expires, a.cpr_expires, a.hipaa_training_on]) if (!isDate(d)) bad('Dates must be YYYY-MM-DD');
  return {
    unit_number, unit_key: unit_number.toUpperCase(), first_name, last_name, phone, email, roles, cert_level: a.cert_level as string,
    cert_expires: a.cert_expires || undefined, cpr_expires: a.cpr_expires || undefined, hipaa_training_on: a.hipaa_training_on || undefined, active: a.active ?? true,
  };
}

// Roster. Everyone sees who is on duty and how to reach them; credential and security fields are for oversight roles only.
export const list = query({
  args: { token: v.string() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    const oversight = has(me, 'admin', 'supervisor', 'board', 'privacy');
    const active = await ctx.db.query("call_responders").withIndex("by_open", (q) => q.eq("call_open", true)).take(4000);
    const busy = new Set(active.filter((r) => r.status !== 'cleared').map((r) => r.member_id as string));
    const rows = await ctx.db.query("members").take(MAX_MEMBERS);
    return {
      members: rows.filter((m) => oversight || m.active).map((m) => ({
        id: m._id, unit_number: m.unit_number, first_name: m.first_name, last_name: m.last_name, phone: m.phone, roles: m.roles, cert_level: m.cert_level,
        active: m.active, on_duty: m.on_duty, busy: busy.has(m._id),
        ...(oversight ? { email: m.email, cert_expires: m.cert_expires, cpr_expires: m.cpr_expires, hipaa_training_on: m.hipaa_training_on, totp_enabled: m.totp_enabled, last_login_at: m.last_login_at } : {}),
      })).sort((x, y) => Number(y.active) - Number(x.active) || x.unit_number.localeCompare(y.unit_number, undefined, { numeric: true })),
    };
  },
});

// The email is the sign-in identity, so two members can never share one.
async function emailTaken(ctx: MutationCtx, email: string, except?: Id<"members">) {
  return (await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).take(2)).some((m) => m._id !== except);
}

export const create = mutation({
  args: { token: v.string(), ...fieldsV },
  handler: async (ctx, { token, ...fields }): Promise<{ id: Id<"members"> }> => {
    const { me } = await guard(ctx, token, { roles: ['admin'] });
    const f = clean(fields);
    if (await ctx.db.query("members").withIndex("by_unit_key", (q) => q.eq("unit_key", f.unit_key)).unique()) bad('That unit number is already in use');
    if (await emailTaken(ctx, f.email)) bad('That email address already belongs to another member');
    if ((await ctx.db.query("members").take(MAX_MEMBERS)).length >= MAX_MEMBERS) bad('Member limit reached');
    const id = await ctx.db.insert("members", { ...f, on_duty: false, alerts: 'all', totp_enabled: false, totp_last_step: 0, policy_ack_version: 0 });
    await audit(ctx, me, 'member.create', 'member', id, { unit: f.unit_number, roles: f.roles });
    return { id };
  },
});

export const update = mutation({
  args: { token: v.string(), id: v.id("members"), ...fieldsV },
  handler: async (ctx, { token, id, ...fields }) => {
    const { me } = await guard(ctx, token, { roles: ['admin'] });
    const old = await ctx.db.get(id);
    if (!old) notFound();
    const f = clean(fields);
    const clash = await ctx.db.query("members").withIndex("by_unit_key", (q) => q.eq("unit_key", f.unit_key)).unique();
    if (clash && clash._id !== id) bad('That unit number is already in use');
    if (await emailTaken(ctx, f.email, id)) bad('That email address already belongs to another member');
    if (old!.roles.includes('admin') && old!.active && (!f.roles.includes('admin') || !f.active)) {
      if (id === me.id) bad('You cannot remove your own admin access');
      const others = (await ctx.db.query("members").take(MAX_MEMBERS)).filter((m) => m._id !== id && m.active && m.roles.includes('admin'));
      if (!others.length) bad('At least one active admin is required');
    }
    await ctx.db.patch(id, { ...f, on_duty: old!.on_duty && f.active && f.roles.includes('member') });
    // A role change, deactivation or change of sign-in email takes effect immediately, not at next sign-in.
    if (!f.active || f.email !== old!.email || [...f.roles].sort().join() !== [...old!.roles].sort().join()) await revokeSessions(ctx, id);
    await audit(ctx, me, 'member.update', 'member', id, { roles: f.roles, active: f.active, roles_were: old!.roles });
    return null;
  },
});

/** Lost phone or lost authenticator: signs the member out everywhere, clears a lockout and (optionally) removes two-step so they can enrol again. */
export const resetAccess = mutation({
  args: { token: v.string(), id: v.id("members"), reset_totp: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token, { roles: ['admin'] });
    const m = await ctx.db.get(a.id);
    if (!m) notFound();
    if (a.reset_totp) await ctx.db.patch(a.id, { totp_enabled: false, totp_secret_enc: undefined, totp_last_step: 0 });
    const t = await ctx.db.query("login_throttle").withIndex("by_unit_key", (q) => q.eq("unit_key", m!.unit_key)).unique();
    if (t) await ctx.db.delete(t._id);
    await revokeSessions(ctx, a.id);
    await audit(ctx, me, 'member.reset_access', 'member', a.id, { reset_totp: !!a.reset_totp });
    return null;
  },
});

export const setDuty = mutation({
  args: { token: v.string(), id: v.id("members"), on_duty: v.boolean() },
  handler: async (ctx, a) => {
    const { me } = await guard(ctx, a.token);
    if (a.id !== me.id && !isStaff(me)) forbidden();
    const m = await ctx.db.get(a.id);
    if (!m || !m.active || !m.roles.includes('member')) bad('Only responding members can be on duty');
    if (m!.on_duty !== a.on_duty) await ctx.db.patch(a.id, { on_duty: a.on_duty, duty_updated_at: Date.now() });
    return null;
  },
});
