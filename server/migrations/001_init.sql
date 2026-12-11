create extension if not exists pgcrypto;

create table members (
  id uuid primary key default gen_random_uuid(),
  unit_number text not null,
  first_name text not null,
  last_name text not null,
  phone text not null default '',
  email text not null default '',
  role text not null check (role in ('admin','supervisor','dispatcher','member')),
  cert_level text not null default 'EMT' check (cert_level in ('EMT','AEMT','Paramedic','Driver','None')),
  cert_expires date,
  cpr_expires date,
  active boolean not null default true,
  on_duty boolean not null default false,
  duty_updated_at timestamptz,
  password_hash text not null,
  must_change_password boolean not null default true,
  totp_secret_enc text,
  totp_enabled boolean not null default false,
  totp_last_step bigint not null default 0,
  failed_logins int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);
create unique index members_unit_idx on members (upper(unit_number));

create table sessions (
  token_hash text primary key,
  member_id uuid not null references members(id) on delete cascade,
  csrf text not null,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  expires_at timestamptz not null,
  ip text,
  user_agent text
);
create index sessions_member_idx on sessions (member_id);

create table vehicles (
  id uuid primary key default gen_random_uuid(),
  call_sign text not null unique,
  kind text not null default 'Ambulance',
  station text not null default '',
  in_service boolean not null default true
);

create table hospitals (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  code text not null default '',
  active boolean not null default true
);

create sequence call_number_seq;

-- Identifying details (address, callback, caller, notes) live only in details_enc
-- (AES-256-GCM, app-held key). Plain columns are de-identified and drive reporting.
create table calls (
  id uuid primary key default gen_random_uuid(),
  call_number text not null unique,
  created_at timestamptz not null default now(),
  created_by uuid not null references members(id),
  priority int not null check (priority between 1 and 3),
  nature text not null,
  zone text not null default '',
  details_enc text not null,
  status text not null default 'pending'
    check (status in ('pending','dispatched','enroute','on_scene','transporting','at_hospital','closed','cancelled')),
  disposition text,
  hospital_id uuid references hospitals(id),
  dispatched_at timestamptz,
  enroute_at timestamptz,
  on_scene_at timestamptz,
  transporting_at timestamptz,
  at_hospital_at timestamptz,
  closed_at timestamptz
);
create index calls_created_idx on calls (created_at desc);
create index calls_active_idx on calls (created_at) where status not in ('closed','cancelled');

create table call_responders (
  call_id uuid not null references calls(id) on delete cascade,
  member_id uuid not null references members(id),
  vehicle_id uuid references vehicles(id),
  status text not null default 'dispatched'
    check (status in ('dispatched','enroute','on_scene','transporting','at_hospital','cleared')),
  dispatched_at timestamptz not null default now(),
  enroute_at timestamptz,
  on_scene_at timestamptz,
  transporting_at timestamptz,
  at_hospital_at timestamptz,
  cleared_at timestamptz,
  primary key (call_id, member_id)
);
create index call_responders_member_idx on call_responders (member_id, dispatched_at desc);

create table call_events (
  id bigserial primary key,
  call_id uuid not null references calls(id) on delete cascade,
  at timestamptz not null default now(),
  member_id uuid references members(id),
  kind text not null,
  summary text not null default '',   -- never contains PHI
  note_enc text                       -- free-text notes, encrypted
);
create index call_events_call_idx on call_events (call_id, id);

create table pcrs (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references calls(id),
  author_id uuid not null references members(id),
  status text not null default 'draft' check (status in ('draft','submitted','returned','approved')),
  version int not null default 1,
  data_enc text not null,
  -- de-identified facets for aggregate reporting
  outcome text,
  hospital_id uuid references hospitals(id),
  impression text,
  age_group text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  reviewed_by uuid references members(id),
  reviewed_at timestamptz,
  review_note_enc text
);
create index pcrs_call_idx on pcrs (call_id);
create index pcrs_status_idx on pcrs (status, updated_at desc);
create index pcrs_author_idx on pcrs (author_id, updated_at desc);

create table pcr_addenda (
  id bigserial primary key,
  pcr_id uuid not null references pcrs(id),
  author_id uuid not null references members(id),
  at timestamptz not null default now(),
  text_enc text not null
);

create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  member_id uuid,
  unit_number text,
  action text not null,
  entity text,
  entity_id text,
  ip text,
  detail jsonb
);
create index audit_at_idx on audit_log (at desc);
create index audit_member_idx on audit_log (member_id, at desc);
create index audit_entity_idx on audit_log (entity, entity_id);

-- Audit trail and addenda are append-only, even for the application's own role.
create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger audit_log_immutable before update or delete or truncate on audit_log
  for each statement execute function forbid_change();
create trigger pcr_addenda_immutable before update or delete or truncate on pcr_addenda
  for each statement execute function forbid_change();

-- An approved PCR is a locked medical record.
create function pcr_lock() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then raise exception 'only draft PCRs can be deleted'; end if;
    return old;
  end if;
  if old.status = 'approved' then raise exception 'approved PCR is locked'; end if;
  return new;
end $$;
create trigger pcrs_lock before update or delete on pcrs
  for each row execute function pcr_lock();
