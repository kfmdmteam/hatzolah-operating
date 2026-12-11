-- People hold several roles at once (a board member who also rides; a dispatcher who is also an EMT).
alter table members add column roles text[];
update members set roles = array[role];
alter table members alter column roles set not null,
  add constraint members_roles_valid check (cardinality(roles) > 0 and roles <@ array['admin','supervisor','dispatcher','member','service','board','privacy']),
  drop column role,
  add column hipaa_training_on date,
  add column policy_ack_version int not null default 0,
  add column policy_ack_at timestamptz,
  add column last_login_at timestamptz;

-- Dispatch
alter table calls add column als_requested_at timestamptz;

create table dispatch_shifts (
  id bigserial primary key,
  member_id uuid not null references members(id),
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create unique index dispatch_shifts_open_idx on dispatch_shifts (member_id) where ended_at is null;

-- Dispatch <-> members messaging. Text is encrypted: people will mention addresses and patients.
create table messages (
  id bigserial primary key,
  at timestamptz not null default now(),
  author_id uuid not null references members(id),
  urgent boolean not null default false,
  text_enc text not null
);

-- Phone alerts (Web Push). Payloads are end-to-end encrypted to the device by the push protocol.
alter table members add column alerts text not null default 'all' check (alerts in ('all','on_duty','off'));
create table push_subscriptions (
  endpoint text primary key,
  member_id uuid not null references members(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now()
);
create index push_subscriptions_member_idx on push_subscriptions (member_id);

-- Additional credentials per member (state EMT card, EVOC/driver, ACLS, PALS ...)
create table credentials (
  id bigserial primary key,
  member_id uuid not null references members(id) on delete cascade,
  kind text not null,
  number text not null default '',
  issued_on date,
  expires_on date,
  notes text not null default ''
);
create index credentials_member_idx on credentials (member_id);

-- Continuing medical education (hours toward recertification)
create table cme_records (
  id bigserial primary key,
  member_id uuid not null references members(id) on delete cascade,
  completed_on date not null,
  topic text not null,
  category text not null default 'General',
  hours numeric(5,2) not null check (hours > 0 and hours <= 100),
  provider text not null default '',
  verified_by uuid references members(id),
  created_at timestamptz not null default now()
);
create index cme_member_idx on cme_records (member_id, completed_on desc);

-- Stock / inventory
create table stock_locations (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  vehicle_id uuid references vehicles(id),
  active boolean not null default true
);
create table stock_items (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  category text not null default 'General',
  unit text not null default 'each',
  active boolean not null default true
);
create table stock_levels (
  item_id uuid not null references stock_items(id),
  location_id uuid not null references stock_locations(id),
  qty int not null default 0 check (qty >= 0),
  min_qty int not null default 0 check (min_qty >= 0),
  expires_on date,
  updated_at timestamptz not null default now(),
  primary key (item_id, location_id)
);
create table stock_moves (
  id bigserial primary key,
  at timestamptz not null default now(),
  member_id uuid not null references members(id),
  item_id uuid not null references stock_items(id),
  location_id uuid not null references stock_locations(id),
  delta int not null,
  qty_after int not null,
  reason text not null check (reason in ('restock','used','expired','count','transfer','damaged')),
  note text not null default ''
);
create index stock_moves_item_idx on stock_moves (item_id, at desc);

-- Fleet (service unit)
create table vehicle_logs (
  id bigserial primary key,
  vehicle_id uuid not null references vehicles(id),
  at timestamptz not null default now(),
  member_id uuid not null references members(id),
  kind text not null check (kind in ('check','issue','maintenance','restock','fuel')),
  ok boolean not null default true,
  odometer int,
  notes text not null default '',
  resolved_at timestamptz,
  resolved_by uuid references members(id)
);
create index vehicle_logs_vehicle_idx on vehicle_logs (vehicle_id, at desc);

-- HIPAA: emergency ("break-glass") access, 45 CFR 164.312(a)(2)(ii)
create table emergency_access (
  id bigserial primary key,
  at timestamptz not null default now(),
  member_id uuid not null references members(id),
  entity text not null check (entity in ('call','pcr')),
  entity_id uuid not null,
  reason text not null,
  expires_at timestamptz not null,
  reviewed_by uuid references members(id),
  reviewed_at timestamptz,
  review_note text
);
create index emergency_access_lookup_idx on emergency_access (member_id, entity, entity_id, expires_at);

-- HIPAA: accounting of disclosures, 45 CFR 164.528 (kept at least six years)
create table disclosures (
  id bigserial primary key,
  pcr_id uuid not null references pcrs(id),
  recorded_at timestamptz not null default now(),
  recorded_by uuid not null references members(id),
  disclosed_on date not null,
  purpose text not null,
  details_enc text not null          -- recipient, address, description
);
create trigger disclosures_immutable before update or delete or truncate on disclosures
  for each statement execute function forbid_change();

-- HIPAA: security incident tracking, 45 CFR 164.308(a)(6)
create table incidents (
  id uuid primary key default gen_random_uuid(),
  opened_at timestamptz not null default now(),
  reported_by uuid not null references members(id),
  severity text not null default 'low' check (severity in ('low','medium','high')),
  status text not null default 'open' check (status in ('open','investigating','closed')),
  breach boolean,                    -- determination after risk assessment
  title text not null,
  details_enc text not null,
  resolution_enc text,
  closed_at timestamptz,
  closed_by uuid references members(id)
);

-- Key rotation re-encrypts locked rows without changing their meaning; it announces itself with this setting.
create or replace function forbid_change() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and current_setting('ems.key_rotation', true) = 'on' then return null; end if;
  raise exception '% is append-only', tg_table_name;
end $$;
create or replace function pcr_lock() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then raise exception 'only draft PCRs can be deleted'; end if;
    return old;
  end if;
  if old.status = 'approved' and not (current_setting('ems.key_rotation', true) = 'on' and new.status = 'approved') then
    raise exception 'approved PCR is locked';
  end if;
  return new;
end $$;
