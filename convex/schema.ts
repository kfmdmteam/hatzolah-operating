import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const ts = v.optional(v.number());
export const roleV = v.union(v.literal('admin'), v.literal('supervisor'), v.literal('dispatcher'), v.literal('member'),
  v.literal('service'), v.literal('board'), v.literal('privacy'));
export const responderStatusV = v.union(v.literal('dispatched'), v.literal('enroute'), v.literal('on_scene'), v.literal('transporting'),
  v.literal('at_hospital'), v.literal('cleared'));
const counts = v.array(v.object({ k: v.string(), n: v.number() })); // bounded list, not a map: keys may be any text

export default defineSchema({
  members: defineTable({
    unit_number: v.string(), unit_key: v.string(), first_name: v.string(), last_name: v.string(), phone: v.string(), email: v.string(),
    roles: v.array(roleV), cert_level: v.string(), cert_expires: v.optional(v.string()), cpr_expires: v.optional(v.string()),
    hipaa_training_on: v.optional(v.string()), active: v.boolean(), on_duty: v.boolean(), duty_updated_at: ts,
    alerts: v.union(v.literal('all'), v.literal('on_duty'), v.literal('off')),
    password_hash: v.optional(v.string()), must_change_password: v.optional(v.boolean()), // unused since sign-in moved to Clerk; kept so rows written before then still validate
    totp_secret_enc: v.optional(v.string()), totp_enabled: v.boolean(),
    totp_last_step: v.number(), policy_ack_version: v.number(), policy_ack_at: ts, last_login_at: ts,
  }).index("by_unit_key", ["unit_key"]).index("by_email", ["email"]),

  sessions: defineTable({
    token_hash: v.string(), member_id: v.id("members"), created_at: v.number(), last_seen: v.number(), expires_at: v.number(), user_agent: v.string(),
  }).index("by_hash", ["token_hash"]).index("by_member", ["member_id"]).index("by_expiry", ["expires_at"]),

  login_throttle: defineTable({ unit_key: v.string(), fails: v.number(), window_start: v.number(), locked_until: v.number() }).index("by_unit_key", ["unit_key"]),

  // An audited "open this record" grant. Detail queries refuse to return patient data without one,
  // so every look at a closed call or a patient report has an audit entry by construction.
  view_grants: defineTable({
    session_id: v.id("sessions"), entity: v.string(), entity_id: v.string(), expires_at: v.number(), emergency: v.boolean(),
  }).index("by_session_entity", ["session_id", "entity", "entity_id"]).index("by_expiry", ["expires_at"]),

  vehicles: defineTable({ call_sign: v.string(), kind: v.string(), station: v.string(), in_service: v.boolean() }).index("by_call_sign", ["call_sign"]),
  hospitals: defineTable({ name: v.string(), code: v.string(), active: v.boolean() }).index("by_name", ["name"]),
  counters: defineTable({ name: v.string(), n: v.number() }).index("by_name", ["name"]),

  calls: defineTable({
    request_id: v.string(),               // client-generated; makes "create call" safe to retry
    call_number: v.string(), created_at: v.number(), created_by: v.id("members"), priority: v.number(), nature: v.string(), zone: v.string(),
    details_enc: v.string(),               // address, callback, caller, notes: AES-256-GCM, bound to this document
    status: v.string(), open: v.boolean(), disposition: v.optional(v.string()), hospital_id: v.optional(v.id("hospitals")),
    als_requested_at: ts, dispatched_at: ts, enroute_at: ts, on_scene_at: ts, transporting_at: ts, at_hospital_at: ts, closed_at: ts,
    event_seq: v.number(), needs_pcr: v.boolean(), day: v.string(),
    alarms: v.array(v.object({ kind: v.string(), at: v.number(), cleared_at: ts })),
    alert: v.object({ sent: v.number(), failed: v.number(), attempts: v.number(), last_at: ts }),
  }).index("by_open", ["open", "priority", "created_at"]).index("by_created", ["created_at"]).index("by_request", ["request_id"])
    .index("by_number", ["call_number"]).index("by_day", ["day", "created_at"]).index("by_needs_pcr", ["needs_pcr", "created_at"]),

  call_responders: defineTable({
    call_id: v.id("calls"), member_id: v.id("members"), vehicle_id: v.optional(v.id("vehicles")), status: responderStatusV, call_open: v.boolean(),
    dispatched_at: v.number(), enroute_at: ts, on_scene_at: ts, transporting_at: ts, at_hospital_at: ts, cleared_at: ts, changed_at: v.number(),
  }).index("by_call", ["call_id"]).index("by_member", ["member_id", "dispatched_at"]).index("by_open", ["call_open"]),

  call_events: defineTable({
    call_id: v.id("calls"), seq: v.number(), at: v.number(), member_id: v.optional(v.id("members")), unit_number: v.string(),
    kind: v.string(), summary: v.string(), note_enc: v.optional(v.string()),
  }).index("by_call", ["call_id", "seq"]),

  pcrs: defineTable({
    call_id: v.id("calls"), author_id: v.id("members"), status: v.string(), version: v.number(), data_enc: v.string(),
    outcome: v.optional(v.string()), hospital_id: v.optional(v.id("hospitals")), impression: v.optional(v.string()), age_group: v.optional(v.string()),
    created_at: v.number(), updated_at: v.number(), submitted_at: ts, reviewed_by: v.optional(v.id("members")), reviewed_at: ts,
    review_note_enc: v.optional(v.string()), counted: v.boolean(),
  }).index("by_call", ["call_id"]).index("by_status", ["status", "updated_at"]).index("by_author", ["author_id", "updated_at"]),
  pcr_addenda: defineTable({ pcr_id: v.id("pcrs"), author_id: v.id("members"), at: v.number(), text_enc: v.string() }).index("by_pcr", ["pcr_id"]),

  audit_log: defineTable({
    at: v.number(), member_id: v.optional(v.id("members")), unit_number: v.optional(v.string()), action: v.string(),
    entity: v.optional(v.string()), entity_id: v.optional(v.string()), detail: v.optional(v.string()),
  }).index("by_at", ["at"]).index("by_unit", ["unit_number", "at"]).index("by_entity", ["entity_id", "at"]),
  // Tamper evidence: each seal is a SHA-256 over a batch of audit entries plus the previous seal.
  audit_seals: defineTable({ at: v.number(), first_at: v.number(), last_at: v.number(), last_id: v.string(), count: v.number(), prev: v.string(), hash: v.string() }).index("by_at", ["at"]),

  dispatch_desk: defineTable({ member_id: v.id("members"), started_at: v.number(), heartbeat_at: v.number() }).index("by_member", ["member_id"]),
  system_alarms: defineTable({ kind: v.string(), at: v.number(), cleared_at: ts, detail: v.string() }).index("by_kind", ["kind", "at"]),
  messages: defineTable({ at: v.number(), author_id: v.id("members"), urgent: v.boolean(), text_enc: v.string() }).index("by_at", ["at"]),
  push_subscriptions: defineTable({ endpoint: v.string(), member_id: v.id("members"), p256dh: v.string(), auth: v.string(), user_agent: v.string(), created_at: v.number() })
    .index("by_endpoint", ["endpoint"]).index("by_member", ["member_id"]),

  emergency_access: defineTable({
    at: v.number(), member_id: v.id("members"), entity: v.string(), entity_id: v.string(), reason: v.string(), expires_at: v.number(),
    reviewed_by: v.optional(v.id("members")), reviewed_at: ts, review_note: v.optional(v.string()),
  }).index("by_member_entity", ["member_id", "entity", "entity_id"]).index("by_at", ["at"]),
  disclosures: defineTable({ pcr_id: v.id("pcrs"), recorded_at: v.number(), recorded_by: v.id("members"), disclosed_on: v.string(), purpose: v.string(), details_enc: v.string() })
    .index("by_pcr", ["pcr_id"]).index("by_recorded", ["recorded_at"]),
  incidents: defineTable({
    opened_at: v.number(), reported_by: v.id("members"), severity: v.string(), status: v.string(), breach: v.optional(v.boolean()), title: v.string(),
    details_enc: v.string(), resolution_enc: v.optional(v.string()), closed_at: ts, closed_by: v.optional(v.id("members")),
  }).index("by_opened", ["opened_at"]),

  vehicle_logs: defineTable({
    vehicle_id: v.id("vehicles"), at: v.number(), member_id: v.id("members"), kind: v.string(), ok: v.boolean(), odometer: v.optional(v.number()),
    notes: v.string(), resolved_at: ts, resolved_by: v.optional(v.id("members")), open_issue: v.boolean(),
  }).index("by_at", ["at"]).index("by_vehicle", ["vehicle_id", "at"]).index("by_open_issue", ["open_issue", "at"]),
  stock_locations: defineTable({ name: v.string(), vehicle_id: v.optional(v.id("vehicles")), active: v.boolean() }).index("by_name", ["name"]),
  stock_items: defineTable({ name: v.string(), category: v.string(), unit: v.string(), active: v.boolean() }).index("by_name", ["name"]),
  stock_levels: defineTable({ item_id: v.id("stock_items"), location_id: v.id("stock_locations"), qty: v.number(), min_qty: v.number(), expires_on: v.optional(v.string()), updated_at: v.number() })
    .index("by_item_location", ["item_id", "location_id"]),
  stock_moves: defineTable({ at: v.number(), member_id: v.id("members"), item_id: v.id("stock_items"), location_id: v.id("stock_locations"), delta: v.number(), qty_after: v.number(), reason: v.string(), note: v.string() })
    .index("by_at", ["at"]),

  credentials: defineTable({ member_id: v.id("members"), kind: v.string(), number: v.string(), issued_on: v.optional(v.string()), expires_on: v.optional(v.string()), notes: v.string() })
    .index("by_member", ["member_id"]).index("by_expiry", ["expires_on"]),
  // CME. A record counts toward recertification only once verified. Records created by completing a class carry class_id.
  cme_records: defineTable({
    member_id: v.id("members"), completed_on: v.string(), topic: v.string(), category: v.string(), hours: v.number(), provider: v.string(),
    verified_by: v.optional(v.id("members")), rejected_by: v.optional(v.id("members")), review_note: v.optional(v.string()),
    proof: v.optional(v.id("_storage")), class_id: v.optional(v.id("cme_classes")),
  }).index("by_member", ["member_id", "completed_on"]).index("by_date", ["completed_on"]),
  cme_requirements: defineTable({ cert_level: v.string(), cycle_months: v.number(), total_hours: v.number(), categories: v.array(v.object({ k: v.string(), n: v.number() })) }).index("by_level", ["cert_level"]),
  cme_classes: defineTable({
    starts_at: v.number(), topic: v.string(), category: v.string(), hours: v.number(), instructor: v.string(), location: v.string(), notes: v.string(),
    capacity: v.optional(v.number()), status: v.union(v.literal("scheduled"), v.literal("completed"), v.literal("cancelled")), created_by: v.id("members"),
  }).index("by_start", ["starts_at"]),
  cme_signups: defineTable({ class_id: v.id("cme_classes"), member_id: v.id("members"), at: v.number(), attended: v.optional(v.boolean()) })
    .index("by_class", ["class_id"]).index("by_member", ["member_id"]),

  // Pre-aggregated, de-identified statistics. Updated in the same transaction as the event they count,
  // so reports read a fixed, small number of documents no matter how many calls exist.
  stats_daily: defineTable({
    day: v.string(), calls: v.number(), cancelled: v.number(), transported: v.number(), als: v.number(), alarms: v.number(),
    by_nature: counts, by_zone: counts, by_priority: counts, by_disposition: counts, by_hospital: counts, by_hour: v.array(v.number()),
    scene_hist: v.array(v.number()), roll_hist: v.array(v.number()), total_hist: v.array(v.number()),
    pcr_outcome: counts, pcr_impression: counts, pcr_age: counts,
  }).index("by_day", ["day"]),
  stats_member: defineTable({ member_id: v.id("members"), month: v.string(), calls: v.number(), arrived: v.number(), scene_hist: v.array(v.number()), pcrs: v.number(), last_call: v.number() })
    .index("by_month", ["month"]).index("by_member_month", ["member_id", "month"]),
});
