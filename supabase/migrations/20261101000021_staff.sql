-- 0021 Staff: PIN-only staff added by owners/managers, paired till devices, email invitations,
-- staff edits (role, branches, PIN, deactivate), ownership transfer, and plan limits.
-- Members, branch access, pairing codes and invitations are written only through the RPCs below.

-- ===========================================================================
-- Members: kind (a person, or a paired till device) and how a person signs in.
-- ===========================================================================
alter table public.org_members
  add column kind text not null default 'person' check (kind in ('person', 'device')),
  add column login text not null default 'email' check (login in ('email', 'pin', 'device')),
  add column deactivated_at timestamptz,
  add column deactivated_by uuid references auth.users (id),
  -- A device only ever holds a cashier's read rights in its one branch; it never signs anything.
  add constraint org_members_device_kind check ((kind = 'device') = (login = 'device')),
  add constraint org_members_device_cashier check (kind = 'person' or role = 'cashier');

create function private.guard_member_kind()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.kind is distinct from old.kind or new.login is distinct from old.login then
    raise exception 'A member''s kind can''t change' using errcode = '42501', hint = 'not_allowed';
  end if;
  return new;
end;
$$;
create trigger guard_member_kind before update on public.org_members
  for each row execute function private.guard_member_kind();

-- Writes go through the staff RPCs (role rules, plan limits, audit). Owners lose direct UPDATE/DELETE.
drop policy org_members_update on public.org_members;
drop policy org_members_delete on public.org_members;
drop policy member_stores_insert on public.member_stores;
drop policy member_stores_delete on public.member_stores;

-- A PIN set by someone else (initial PIN, reset) must be replaced by its owner before use.
alter table public.member_pins add column must_change boolean not null default false;
-- Its key is provisional: it unlocks the till (to reach the PIN change) but never signs anything,
-- so whoever set the PIN (and made the key in their browser) can't act as that member.
alter table private.member_keys add column provisional boolean not null default false;
grant select (must_change) on public.member_pins to authenticated;

-- The device member a till was paired with (set only by the pairing RPCs).
alter table public.registers add column paired_member_id uuid,
  add foreign key (paired_member_id, org_id) references public.org_members (id, org_id);

create function private.guard_register_pairing()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' and new.paired_member_id is distinct from old.paired_member_id then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return new;
end;
$$;
create trigger guard_register_pairing before update on public.registers
  for each row execute function private.guard_register_pairing();

-- Accounts made for PIN-only staff and devices can't start an organization of their own.
create function private.guard_org_creator()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from auth.users u where u.id = auth.uid()
             and u.raw_app_meta_data ->> 'kind' in ('staff', 'device')) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return new;
end;
$$;
create trigger guard_org_creator before insert on public.organizations
  for each row execute function private.guard_org_creator();

-- ===========================================================================
-- Plan limits (plans.limits: max_users, max_registers). An org without a subscription row
-- (platform/test data) has no limit; every org made by create_organization has one.
-- ===========================================================================
create function private.plan_limit(p_org_id uuid, p_key text)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select (p.limits ->> p_key)::integer
  from public.subscriptions s join public.plans p on p.id = s.plan_id
  where s.org_id = p_org_id;
$$;

create function private.staff_in_use(p_org_id uuid, p_exclude uuid default null)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select (select count(*) from public.org_members m
          where m.org_id = p_org_id and m.kind = 'person' and m.status = 'active'
            and m.id is distinct from p_exclude)::integer;
$$;

create function private.registers_in_use(p_org_id uuid, p_exclude uuid default null)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select (select count(*) from public.registers r
          where r.org_id = p_org_id and r.is_active and r.id is distinct from p_exclude)::integer;
$$;

create function private.lock_plan(p_org_id uuid)
returns void
language sql
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('plan_limit:' || p_org_id::text, 0));
$$;

create function private.enforce_staff_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max integer;
begin
  if new.kind = 'person' and new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') then
    v_max := private.plan_limit(new.org_id, 'max_users');
    if v_max is not null then
      perform private.lock_plan(new.org_id);
      if private.staff_in_use(new.org_id, new.id) >= v_max then
        raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_staff', detail = v_max::text;
      end if;
    end if;
  end if;
  return null;
end;
$$;
-- After the row passes RLS (an outsider's insert is refused as such, not as a full plan).
create trigger enforce_staff_limit after insert or update of status on public.org_members
  for each row execute function private.enforce_staff_limit();

create function private.enforce_register_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max integer;
begin
  if new.is_active and (tg_op = 'INSERT' or not old.is_active) then
    v_max := private.plan_limit(new.org_id, 'max_registers');
    if v_max is not null then
      perform private.lock_plan(new.org_id);
      if private.registers_in_use(new.org_id, new.id) >= v_max then
        raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_registers', detail = v_max::text;
      end if;
    end if;
  end if;
  return null;
end;
$$;
create trigger enforce_register_limit after insert or update of is_active on public.registers
  for each row execute function private.enforce_register_limit();

-- ===========================================================================
-- Pairing codes: a short code (or its QR) that turns a fresh browser into a register's till.
-- Only the hash is kept. Redeemed by the server (service role) for a new device account.
-- ===========================================================================
create table public.pairing_codes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid,                 -- an existing register, or null: a new one named below
  register_name text check (char_length(btrim(register_name)) between 1 and 100),
  register_code text check (register_code ~ '^[A-Z0-9]{1,10}$'),
  code_hash bytea not null unique,
  expires_at timestamptz not null,
  created_by uuid not null default auth.uid() references auth.users (id),
  created_at timestamptz not null default now(),
  used_at timestamptz,
  used_member_id uuid,
  revoked_at timestamptz,
  revoked_by uuid references auth.users (id),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (used_member_id, org_id) references public.org_members (id, org_id),
  check ((register_id is null) = (register_name is not null and register_code is not null))
);
create index pairing_codes_org_id_idx on public.pairing_codes (org_id);
create index pairing_codes_store_id_idx on public.pairing_codes (store_id, created_at desc);
create trigger prevent_delete before delete on public.pairing_codes
  for each row execute function private.prevent_delete();

-- Wrong codes, for the redeem throttle (per client and overall).
create table private.pairing_failures (
  client_key text not null,
  failed_at timestamptz not null default now()
);
create index pairing_failures_at_idx on private.pairing_failures (failed_at);
revoke all on private.pairing_failures from public, anon, authenticated;

-- ===========================================================================
-- Invitations (owners invite managers and owners by email). Only the token's hash is kept.
-- ===========================================================================
create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  email text not null check (email = lower(btrim(email)) and char_length(email) <= 254
                             and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  role public.org_role not null check (role in ('owner', 'manager')),
  token_hash bytea not null unique,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'revoked')),
  expires_at timestamptz not null,
  invited_by uuid not null default auth.uid() references auth.users (id),
  accepted_by uuid references auth.users (id),
  accepted_at timestamptz,
  revoked_by uuid references auth.users (id),
  revoked_at timestamptz,
  sent_count integer not null default 1,
  last_sent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id)
);
create unique index invitations_one_pending on public.invitations (org_id, email) where status = 'pending';
create trigger set_updated_at before update on public.invitations
  for each row execute function private.set_updated_at();
create trigger prevent_delete before delete on public.invitations
  for each row execute function private.prevent_delete();

create table public.invitation_stores (
  invitation_id uuid not null,
  store_id uuid not null,
  org_id uuid not null,
  primary key (invitation_id, store_id),
  foreign key (invitation_id, org_id) references public.invitations (id, org_id),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index invitation_stores_org_id_idx on public.invitation_stores (org_id);
create index invitation_stores_store_id_idx on public.invitation_stores (store_id);

-- identity columns can't move (protect_identity_columns covers org_id/store_id on new tables)
do $$
declare
  t text;
begin
  foreach t in array array['pairing_codes', 'invitations', 'invitation_stores'] loop
    execute format(
      'create trigger protect_identity_columns before update on public.%I
         for each row execute function private.protect_identity_columns()', t);
  end loop;
end;
$$;

alter table public.pairing_codes enable row level security;
alter table public.pairing_codes force row level security;
alter table public.invitations enable row level security;
alter table public.invitations force row level security;
alter table public.invitation_stores enable row level security;
alter table public.invitation_stores force row level security;

-- SELECT only, never the hashes. Writes are RPCs.
revoke all on public.pairing_codes, public.invitations, public.invitation_stores from anon, authenticated;
grant select (id, org_id, store_id, register_id, register_name, register_code, expires_at, created_by, created_at,
              used_at, used_member_id, revoked_at, revoked_by) on public.pairing_codes to authenticated;
grant select (id, org_id, email, role, status, expires_at, invited_by, accepted_by, accepted_at, revoked_by,
              revoked_at, sent_count, last_sent_at, created_at, updated_at) on public.invitations to authenticated;
grant select on public.invitation_stores to authenticated;

create policy pairing_codes_select on public.pairing_codes for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')) or (select private.is_super_admin()));
create policy invitations_select on public.invitations for select to authenticated
  using (org_id in (select private.user_org_ids('{owner}')) or (select private.is_super_admin()));
create policy invitation_stores_select on public.invitation_stores for select to authenticated
  using (org_id in (select private.user_org_ids('{owner}')) or (select private.is_super_admin()));

-- ===========================================================================
-- Helpers
-- ===========================================================================

-- The caller's own active membership as a person (owners/managers manage staff), or not_allowed.
create function private.staff_actor(p_org_id uuid)
returns public.org_members
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_member from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active' and m.kind = 'person'
    and m.role in ('owner', 'manager');
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return v_member;
end;
$$;

-- A paired device works only on its own register (true for anyone else).
create function private.device_may_use(p_register_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1 from public.org_members m join public.registers r on r.org_id = m.org_id
    where r.id = p_register_id and m.user_id = auth.uid() and m.kind = 'device' and m.status = 'active'
      and r.paired_member_id is distinct from m.id);
$$;

create function private.member_store_ids(p_member_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(ms.store_id order by ms.store_id), '{}') from public.member_stores ms
  where ms.member_id = p_member_id;
$$;

-- May this actor manage a member with this role in these branches? Owners: anyone (setting the
-- owner role is for invitations and transfers only). Managers: cashiers of their own branches only.
create function private.can_manage(p_actor public.org_members, p_role public.org_role, p_store_ids uuid[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_actor.role = 'owner' then true
    when p_actor.role = 'manager' then p_role = 'cashier'
      and coalesce(cardinality(p_store_ids), 0) > 0
      and p_store_ids <@ private.member_store_ids(p_actor.id)
    else false
  end;
$$;

-- Distinct active branches of the org, or invalid_stores.
create function private.valid_store_ids(p_org_id uuid, p_store_ids uuid[])
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  select coalesce(array_agg(distinct x order by x), '{}') into v_ids from unnest(coalesce(p_store_ids, '{}')) x;
  if exists (select 1 from unnest(v_ids) x
             where not exists (select 1 from public.stores s where s.id = x and s.org_id = p_org_id and s.is_active)) then
    raise exception 'Invalid branches' using errcode = '22023', hint = 'invalid_stores';
  end if;
  return v_ids;
end;
$$;

-- Same rule as set_my_pin: exactly 6 digits, not one digit repeated, not a run.
create function private.assert_pin_strength(p_pin text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_pin is null or p_pin !~ '^[0-9]{6}$'
     or p_pin ~ '^(.)\1+$'
     or position(p_pin in '0123456789') > 0
     or position(p_pin in '9876543210') > 0 then
    raise exception 'PIN too weak' using errcode = '22023', hint = 'weak_pin';
  end if;
end;
$$;

-- The browser-made secret and its PIN-wrapped copy (same checks as set_my_pin). Returns the wrapped json.
create function private.checked_wrapped_key(p_secret text, p_wrapped jsonb, out o_secret bytea, out o_wrapped jsonb)
language plpgsql
immutable
set search_path = ''
as $$
begin
  begin
    o_secret := decode(p_secret, 'base64');
  exception when others then
    o_secret := null;
  end;
  if o_secret is null or length(o_secret) <> 32
     or jsonb_typeof(p_wrapped) is distinct from 'object'
     or jsonb_typeof(p_wrapped -> 'salt') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iv') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'ct') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iter') is distinct from 'number'
     or length(p_wrapped::text) > 1000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  o_wrapped := jsonb_build_object('salt', p_wrapped ->> 'salt', 'iv', p_wrapped ->> 'iv', 'ct', p_wrapped ->> 'ct',
                                  'iter', (p_wrapped ->> 'iter')::integer);
end;
$$;

-- Sets a member's PIN and a fresh key (old keys revoked). p_must_change: set by someone else.
create function private.store_member_pin(p_member public.org_members, p_pin text, p_secret text, p_wrapped jsonb,
                                         p_must_change boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key record;
  v_key_id uuid;
begin
  perform private.assert_pin_strength(p_pin);
  v_key := private.checked_wrapped_key(p_secret, p_wrapped);
  insert into public.member_pins (member_id, org_id, pin_hash, pin_length, must_change)
  values (p_member.id, p_member.org_id, extensions.crypt(p_pin, extensions.gen_salt('bf', 8)), 6, p_must_change)
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash, pin_length = 6, must_change = excluded.must_change,
        failed_attempts = 0, locked_until = null;
  update private.member_keys set revoked_at = now() where member_id = p_member.id and revoked_at is null;
  insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped, provisional)
  values (p_member.org_id, p_member.id, p_member.user_id, p_member.role, v_key.o_secret, v_key.o_wrapped, p_must_change)
  returning key_id into v_key_id;
  return v_key_id;
end;
$$;

create function private.replace_member_stores(p_member public.org_members, p_store_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.member_stores where member_id = p_member.id and not (store_id = any (p_store_ids));
  insert into public.member_stores (member_id, store_id, org_id)
  select p_member.id, x, p_member.org_id from unnest(p_store_ids) x
  on conflict do nothing;
end;
$$;

create function private.staff_audit(p_org_id uuid, p_action text, p_entity text, p_entity_id uuid,
                                    p_old jsonb, p_new jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
  values (p_org_id, auth.uid(), p_action, p_entity, p_entity_id, p_old, p_new);
$$;

create function private.random_token(p_bytes integer)
returns text
language sql
volatile
set search_path = ''
as $$
  select rtrim(translate(encode(extensions.gen_random_bytes(p_bytes), 'base64'), '+/', '-_'), '=');
$$;

-- ===========================================================================
-- Add a PIN-only staff member. p_user_id is an account the server made for this call (no email
-- login, kind 'staff', created_by the caller) that belongs to no organization yet.
-- ===========================================================================
create function public.add_staff(p_org_id uuid, p_user_id uuid, p_name text, p_phone text, p_role public.org_role,
                                 p_store_ids uuid[], p_pin text, p_secret text, p_wrapped jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_stores uuid[] := private.valid_store_ids(p_org_id, p_store_ids);
  v_member public.org_members%rowtype;
  v_max integer;
begin
  if p_role is null or p_role = 'owner' or cardinality(v_stores) = 0
     or not private.can_manage(v_actor, p_role, v_stores) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if p_name is null or char_length(btrim(p_name)) not between 2 and 100
     or (nullif(btrim(p_phone), '') is not null and btrim(p_phone) !~ '^\+?[0-9]{6,15}$') then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id
                 and u.raw_app_meta_data ->> 'kind' = 'staff'
                 and u.raw_app_meta_data ->> 'created_by' = auth.uid()::text)
     or exists (select 1 from public.org_members m where m.user_id = p_user_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;

  -- Seats promised to pending invitations count too.
  v_max := private.plan_limit(p_org_id, 'max_users');
  if v_max is not null then
    perform private.lock_plan(p_org_id);
    if private.staff_in_use(p_org_id) + (select count(*) from public.invitations i where i.org_id = p_org_id
                                         and i.status = 'pending' and i.expires_at > now()) >= v_max then
      raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_staff', detail = v_max::text;
    end if;
  end if;

  insert into public.org_members (org_id, user_id, role, kind, login)
  values (p_org_id, p_user_id, p_role, 'person', 'pin')
  returning * into v_member;
  perform private.replace_member_stores(v_member, v_stores);
  update public.profiles set full_name = btrim(p_name), phone = nullif(btrim(p_phone), '') where id = p_user_id;
  perform private.store_member_pin(v_member, p_pin, p_secret, p_wrapped, true);
  perform private.staff_audit(p_org_id, 'member.add', 'org_members', v_member.id, null,
    jsonb_build_object('role', p_role, 'store_ids', to_jsonb(v_stores), 'name', btrim(p_name), 'login', 'pin'));
  return v_member.id;
end;
$$;

-- ===========================================================================
-- Edit a member: role (never to owner), branches, and the name/phone of PIN-only staff.
-- ===========================================================================
create function public.update_staff(p_member_id uuid, p_name text, p_phone text, p_role public.org_role,
                                    p_store_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_actor public.org_members%rowtype;
  v_old_stores uuid[];
  v_stores uuid[];
  v_old_profile jsonb;
begin
  select * into v_target from public.org_members m where m.id = p_member_id for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_actor := private.staff_actor(v_target.org_id);
  v_old_stores := private.member_store_ids(v_target.id);
  v_stores := case when p_role = 'owner' then '{}' else private.valid_store_ids(v_target.org_id, p_store_ids) end;
  if v_target.kind <> 'person' or v_target.id = v_actor.id or p_role is null
     or (p_role = 'owner' and v_target.role <> 'owner')
     or (p_role <> 'owner' and cardinality(v_stores) = 0)
     or not private.can_manage(v_actor, v_target.role, v_old_stores)
     or not private.can_manage(v_actor, p_role, v_stores) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_target.login = 'pin' and (p_name is null or char_length(btrim(p_name)) not between 2 and 100
     or (nullif(btrim(p_phone), '') is not null and btrim(p_phone) !~ '^\+?[0-9]{6,15}$')) then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  select case when v_target.login = 'pin' then jsonb_build_object('name', p.full_name, 'phone', p.phone) else '{}' end
    into v_old_profile from public.profiles p where p.id = v_target.user_id;
  if p_role <> v_target.role then
    update public.org_members set role = p_role where id = v_target.id;
    -- Their keys were revoked with the role: the next till they open asks for a new PIN (current one checked).
    update public.member_pins set must_change = true where member_id = v_target.id;
  end if;
  perform private.replace_member_stores(v_target, v_stores);
  if v_target.login = 'pin' then
    update public.profiles set full_name = btrim(p_name), phone = nullif(btrim(p_phone), '') where id = v_target.user_id;
  end if;
  perform private.staff_audit(v_target.org_id, 'member.update', 'org_members', v_target.id,
    jsonb_build_object('role', v_target.role, 'store_ids', to_jsonb(v_old_stores)) || v_old_profile,
    jsonb_build_object('role', p_role, 'store_ids', to_jsonb(v_stores))
      || case when v_target.login = 'pin'
              then jsonb_build_object('name', btrim(p_name), 'phone', nullif(btrim(p_phone), '')) else '{}' end);
end;
$$;

-- ===========================================================================
-- Deactivate (history kept, keys revoked by revoke_member_keys, gone from tills on their next
-- pull) or reactivate (plan limit applies).
-- ===========================================================================
create function public.set_staff_status(p_member_id uuid, p_active boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_actor public.org_members%rowtype;
begin
  select * into v_target from public.org_members m where m.id = p_member_id for update;
  if not found or p_active is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_actor := private.staff_actor(v_target.org_id);
  if v_target.kind <> 'person' or v_target.id = v_actor.id
     or not private.can_manage(v_actor, v_target.role, private.member_store_ids(v_target.id)) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if (v_target.status = 'active') = p_active then
    return;
  end if;
  update public.org_members
  set status = case when p_active then 'active' else 'disabled' end::public.member_status,
      deactivated_at = case when p_active then null else now() end,
      deactivated_by = case when p_active then null else auth.uid() end
  where id = v_target.id;
  -- Keys were revoked with the status: a returning member sets a new PIN at their next till (current one checked).
  if p_active then
    update public.member_pins set must_change = true where member_id = v_target.id;
  end if;
  perform private.staff_audit(v_target.org_id, case when p_active then 'member.reactivate' else 'member.deactivate' end,
    'org_members', v_target.id, jsonb_build_object('status', v_target.status),
    jsonb_build_object('status', case when p_active then 'active' else 'disabled' end));
end;
$$;

-- A new PIN set by an owner/manager for someone else: must be changed at their next sign-in.
create function public.reset_staff_pin(p_member_id uuid, p_pin text, p_secret text, p_wrapped jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target public.org_members%rowtype;
  v_actor public.org_members%rowtype;
  v_key_id uuid;
begin
  select * into v_target from public.org_members m where m.id = p_member_id;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_actor := private.staff_actor(v_target.org_id);
  -- An owner's PIN (it confirms a transfer) is only ever set by that owner.
  if v_target.kind <> 'person' or v_target.status <> 'active' or v_target.id = v_actor.id or v_target.role = 'owner'
     or not private.can_manage(v_actor, v_target.role, private.member_store_ids(v_target.id)) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_key_id := private.store_member_pin(v_target, p_pin, p_secret, p_wrapped, true);
  perform private.staff_audit(v_target.org_id, 'member.pin_reset', 'org_members', v_target.id, null, null);
  return v_key_id;
end;
$$;

-- ===========================================================================
-- A member replaces a PIN someone else set, on a till (no email session needed): the current PIN
-- is checked here with the usual lockout (5 wrong → 15 min, doubling, 24 h cap).
-- Returns {ok, key_id} or {ok: false, reason}.
-- ===========================================================================
create function public.change_pin_on_till(p_register_id uuid, p_device_id uuid, p_member_id uuid, p_old_pin text,
                                          p_new_pin text, p_secret text, p_wrapped jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_register public.registers%rowtype;
  v_member public.org_members%rowtype;
  v_pin public.member_pins%rowtype;
  v_failures integer;
  v_key_id uuid;
begin
  select r.* into v_register from public.registers r
  where r.id = p_register_id and r.is_active and r.store_id in (select private.user_store_ids());
  if not found or not private.device_may_use(p_register_id) then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  -- Only from the till this session claimed.
  if not exists (select 1 from public.register_devices d where d.register_id = p_register_id
                 and d.device_id = p_device_id and d.released_at is null and d.claimed_by = auth.uid()) then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;
  select * into v_member from public.org_members m
  where m.id = p_member_id and m.org_id = v_register.org_id and m.status = 'active' and m.kind = 'person';
  if not found or not private.member_can_access_store(v_member.id, v_register.store_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.assert_pin_strength(p_new_pin);

  -- Same per-caller cap as every server PIN check (check_approver_pin).
  perform pg_advisory_xact_lock(hashtextextended('pin_attempts:' || auth.uid()::text, 0));
  if (select count(*) from public.audit_log a
      where a.actor_id = auth.uid() and a.action = 'pin.failed' and a.created_at > now() - interval '1 hour') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;
  -- Only a PIN someone else set (anyone else changes their own PIN signed in, with set_my_pin).
  select * into v_pin from public.member_pins where member_id = v_member.id for update;
  if not found or not v_pin.must_change then
    return jsonb_build_object('ok', false, 'reason', 'no_pin');
  end if;
  if v_pin.locked_until is not null and v_pin.locked_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  if p_old_pin is null or p_old_pin !~ '^[0-9]{4,6}$'
     or extensions.crypt(p_old_pin, v_pin.pin_hash) <> v_pin.pin_hash then
    v_failures := v_pin.failed_attempts + 1;
    update public.member_pins
    set failed_attempts = v_failures,
        locked_until = case
          when v_failures % 5 = 0
            then now() + least(interval '15 minutes' * power(2, v_failures / 5 - 1), interval '24 hours')
          else locked_until
        end
    where member_id = v_member.id;
    insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
    values (v_member.org_id, auth.uid(), 'pin.failed', 'member_pins', v_member.id,
            jsonb_build_object('store_id', v_register.store_id, 'failed_attempts', v_failures));
    return jsonb_build_object('ok', false, 'reason', case when v_failures % 5 = 0 then 'locked' else 'wrong_pin' end);
  end if;
  if p_old_pin = p_new_pin then
    return jsonb_build_object('ok', false, 'reason', 'same_pin');
  end if;

  v_key_id := private.store_member_pin(v_member, p_new_pin, p_secret, p_wrapped, false);
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (v_member.org_id, auth.uid(), 'member.pin_change', 'org_members', v_member.id,
          jsonb_build_object('register_id', p_register_id, 'member_id', v_member.id));
  return jsonb_build_object('ok', true, 'key_id', v_key_id);
end;
$$;

-- set_my_pin (web /change-pin, settings): a person only; clears must_change.
create or replace function public.set_my_pin(p_org_id uuid, p_pin text, p_secret text, p_wrapped jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_member from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active' and m.kind = 'person';
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return private.store_member_pin(v_member, p_pin, p_secret, p_wrapped, false);
end;
$$;

-- ===========================================================================
-- Pairing
-- ===========================================================================
create function private.pairing_hash(p_code text)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select extensions.digest(p_code, 'sha256');
$$;

-- Owner/manager of the branch: a code valid 15 minutes, shown once. p_register_id pairs an existing
-- register (the new device replaces its current one); otherwise a new register named p_name/p_code.
create function public.create_pairing_code(p_store_id uuid, p_register_id uuid, p_name text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_store public.stores%rowtype;
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; -- Crockford base32
  v_bytes bytea := extensions.gen_random_bytes(8);
  v_code text := '';
  v_name text := nullif(btrim(p_name), '');
  v_reg_code text := upper(nullif(btrim(p_code), ''));
  v_max integer;
  v_row public.pairing_codes%rowtype;
begin
  select * into v_store from public.stores s
  where s.id = p_store_id and s.is_active and s.id in (select private.user_store_ids('{owner,manager}'));
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.staff_actor(v_store.org_id);

  if p_register_id is not null then
    if not exists (select 1 from public.registers r where r.id = p_register_id and r.store_id = p_store_id and r.is_active) then
      raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
    end if;
    v_name := null;
    v_reg_code := null;
  else
    if v_name is null or char_length(v_name) > 100 or v_reg_code is null or v_reg_code !~ '^[A-Z0-9]{1,10}$' then
      raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
    end if;
    if exists (select 1 from public.registers r where r.store_id = p_store_id and r.code = v_reg_code)
       or exists (select 1 from public.pairing_codes c where c.store_id = p_store_id and c.register_code = v_reg_code
                  and c.used_at is null and c.revoked_at is null and c.expires_at > now()) then
      raise exception 'Register code taken' using errcode = '23505', hint = 'code_taken';
    end if;
    -- A new register needs a free seat, counting codes already handed out.
    v_max := private.plan_limit(v_store.org_id, 'max_registers');
    if v_max is not null then
      perform private.lock_plan(v_store.org_id);
      if private.registers_in_use(v_store.org_id) + (select count(*) from public.pairing_codes c
           where c.org_id = v_store.org_id and c.register_id is null and c.used_at is null
             and c.revoked_at is null and c.expires_at > now()) >= v_max then
        raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_registers', detail = v_max::text;
      end if;
    end if;
  end if;
  if (select count(*) from public.pairing_codes c where c.store_id = p_store_id and c.used_at is null
      and c.revoked_at is null and c.expires_at > now()) >= 10 then
    raise exception 'Too many codes' using errcode = 'P0001', hint = 'too_many_codes';
  end if;

  for i in 0..7 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  insert into public.pairing_codes (org_id, store_id, register_id, register_name, register_code, code_hash, expires_at)
  values (v_store.org_id, p_store_id, p_register_id, v_name, v_reg_code, private.pairing_hash(v_code),
          now() + interval '15 minutes')
  returning * into v_row;
  perform private.staff_audit(v_store.org_id, 'register.pair_code', 'pairing_codes', v_row.id, null,
    jsonb_build_object('store_id', p_store_id, 'register_id', p_register_id, 'register_code', v_reg_code));
  return jsonb_build_object('id', v_row.id, 'code', v_code, 'expires_at', v_row.expires_at);
end;
$$;

create function public.revoke_pairing_code(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.pairing_codes%rowtype;
begin
  update public.pairing_codes set revoked_at = now(), revoked_by = auth.uid()
  where id = p_id and used_at is null and revoked_at is null
    and store_id in (select private.user_store_ids('{owner,manager}'))
  returning * into v_row;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.staff_audit(v_row.org_id, 'register.pair_code_revoke', 'pairing_codes', v_row.id, null, null);
end;
$$;

-- Server only (service role): the device account p_device_user_id (kind 'device', no organization)
-- becomes the till of the code's register. p_client_key throttles wrong guesses per client.
-- Returns {ok, org_id, store_id, register_id} or {ok: false, reason}.
create function public.redeem_pairing_code(p_code text, p_device_user_id uuid, p_client_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := translate(upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g')), 'OIL', '011');
  v_key text := left(coalesce(nullif(p_client_key, ''), 'unknown'), 100);
  v_row public.pairing_codes%rowtype;
  v_register public.registers%rowtype;
  v_member public.org_members%rowtype;
  v_reason text;
begin
  perform pg_advisory_xact_lock(hashtextextended('pairing_redeem', 0));
  delete from private.pairing_failures where failed_at < now() - interval '1 day';
  if (select count(*) from private.pairing_failures f where f.client_key = v_key
      and f.failed_at > now() - interval '10 minutes') >= 10
     or (select count(*) from private.pairing_failures f where f.failed_at > now() - interval '10 minutes') >= 5000 then
    return jsonb_build_object('ok', false, 'reason', 'try_later');
  end if;

  if v_code ~ '^[0-9A-Z]{8}$' then
    select * into v_row from public.pairing_codes c where c.code_hash = private.pairing_hash(v_code) for update;
  end if;
  v_reason := case
    when v_row.id is null or v_row.revoked_at is not null then 'pairing_code_invalid'
    when v_row.used_at is not null then 'pairing_code_used'
    when v_row.expires_at <= now() then 'pairing_code_expired'
  end;
  if v_reason is null and not exists (select 1 from public.stores s where s.id = v_row.store_id and s.is_active) then
    v_reason := 'pairing_code_invalid';
  end if;
  if v_reason is not null then
    insert into private.pairing_failures (client_key) values (v_key);
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;
  if not exists (select 1 from auth.users u where u.id = p_device_user_id and u.raw_app_meta_data ->> 'kind' = 'device')
     or exists (select 1 from public.org_members m where m.user_id = p_device_user_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;

  if v_row.register_id is null then
    if exists (select 1 from public.registers r where r.store_id = v_row.store_id and r.code = v_row.register_code) then
      raise exception 'Register code taken' using errcode = '23505', hint = 'code_taken';
    end if;
    insert into public.registers (org_id, store_id, name, code)
    values (v_row.org_id, v_row.store_id, v_row.register_name, v_row.register_code)
    returning * into v_register;
  else
    select * into v_register from public.registers r where r.id = v_row.register_id and r.is_active for update;
    if not found then
      insert into private.pairing_failures (client_key) values (v_key);
      return jsonb_build_object('ok', false, 'reason', 'pairing_code_invalid');
    end if;
    -- The device it replaces stops working, unless it still holds sales the server doesn't have
    -- (then an owner/manager unpairs it on purpose first). The code stays usable meanwhile.
    if v_register.paired_member_id is not null then
      select * into v_member from public.org_members m where m.id = v_register.paired_member_id;
      if v_member.status = 'active' then
        if (select coalesce(sum(d.pending_count + d.failed_count), 0) from public.register_devices d
            where d.claimed_by = v_member.user_id) > 0 then
          return jsonb_build_object('ok', false, 'reason', 'previous_device_pending');
        end if;
        update public.org_members set status = 'disabled', deactivated_at = now(), deactivated_by = v_row.created_by
        where id = v_member.id;
      end if;
    end if;
  end if;

  insert into public.org_members (org_id, user_id, role, kind, login)
  values (v_row.org_id, p_device_user_id, 'cashier', 'device', 'device')
  returning * into v_member;
  insert into public.member_stores (member_id, store_id, org_id) values (v_member.id, v_row.store_id, v_row.org_id);
  update public.profiles set full_name = v_register.name where id = p_device_user_id;
  update public.registers set paired_member_id = v_member.id where id = v_register.id;

  -- The register's current device (if any) becomes push-only, as with a takeover; its enrolled
  -- approver keys stop working. The new device claims the register when it boots.
  update public.register_devices set released_at = now() where register_id = v_register.id and released_at is null;
  update private.member_keys set revoked_at = now() where register_id = v_register.id and revoked_at is null;

  update public.pairing_codes set used_at = now(), used_member_id = v_member.id where id = v_row.id;
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (v_row.org_id, p_device_user_id, 'register.pair', 'registers', v_register.id,
          jsonb_build_object('code_id', v_row.id, 'code_created_by', v_row.created_by, 'member_id', v_member.id,
                             'store_id', v_row.store_id, 'new_register', v_row.register_id is null));
  return jsonb_build_object('ok', true, 'org_id', v_row.org_id, 'store_id', v_row.store_id,
                            'register_id', v_register.id);
end;
$$;

-- Server only, before it makes a device account: the same throttle and code checks as the redeem,
-- so a bad code costs no account. {ok} or {ok: false, reason}.
create function public.pairing_precheck(p_code text, p_client_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := translate(upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g')), 'OIL', '011');
  v_key text := left(coalesce(nullif(p_client_key, ''), 'unknown'), 100);
  v_row public.pairing_codes%rowtype;
  v_reason text;
begin
  if (select count(*) from private.pairing_failures f where f.client_key = v_key
      and f.failed_at > now() - interval '10 minutes') >= 10
     or (select count(*) from private.pairing_failures f where f.failed_at > now() - interval '10 minutes') >= 5000 then
    return jsonb_build_object('ok', false, 'reason', 'try_later');
  end if;
  if v_code ~ '^[0-9A-Z]{8}$' then
    select * into v_row from public.pairing_codes c where c.code_hash = private.pairing_hash(v_code);
  end if;
  v_reason := case
    when v_row.id is null or v_row.revoked_at is not null then 'pairing_code_invalid'
    when v_row.used_at is not null then 'pairing_code_used'
    when v_row.expires_at <= now() then 'pairing_code_expired'
  end;
  if v_reason is not null then
    insert into private.pairing_failures (client_key) values (v_key);
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Owner/manager: a paired device stops working (its session loses every right). Refused while it
-- reported unsynced rows, unless p_force (they would stay on that device).
create function public.unpair_device(p_member_id uuid, p_force boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_pending integer;
begin
  select * into v_member from public.org_members m where m.id = p_member_id and m.kind = 'device' for update;
  if not found or not exists (select 1 from public.member_stores ms where ms.member_id = v_member.id
                              and ms.store_id in (select private.user_store_ids('{owner,manager}'))) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.staff_actor(v_member.org_id);
  if v_member.status <> 'active' then
    return jsonb_build_object('ok', true);
  end if;
  select coalesce(sum(d.pending_count + d.failed_count), 0) into v_pending from public.register_devices d
  where d.claimed_by = v_member.user_id;
  if v_pending > 0 and not coalesce(p_force, false) then
    return jsonb_build_object('ok', false, 'reason', 'pending', 'pending_count', v_pending);
  end if;
  update public.org_members set status = 'disabled', deactivated_at = now(), deactivated_by = auth.uid()
  where id = v_member.id;
  update public.registers set paired_member_id = null where paired_member_id = v_member.id;
  update private.member_keys k set revoked_at = now()
  where k.revoked_at is null and (k.register_id, k.device_id) in
    (select d.register_id, d.device_id from public.register_devices d where d.claimed_by = v_member.user_id);
  update public.register_devices set released_at = now() where claimed_by = v_member.user_id and released_at is null;
  perform private.staff_audit(v_member.org_id, 'register.unpair', 'org_members', v_member.id, null,
    jsonb_build_object('pending_count', v_pending, 'forced', coalesce(p_force, false)));
  return jsonb_build_object('ok', true);
end;
$$;

-- ===========================================================================
-- Invitations
-- ===========================================================================
create function public.create_invitation(p_org_id uuid, p_email text, p_role public.org_role, p_store_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_email text := lower(btrim(p_email));
  v_stores uuid[];
  v_token text := private.random_token(32);
  v_max integer;
  v_row public.invitations%rowtype;
begin
  if v_actor.role <> 'owner' or p_role is null or p_role not in ('owner', 'manager') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_email is null or char_length(v_email) > 254 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_email';
  end if;
  v_stores := case when p_role = 'owner' then '{}' else private.valid_store_ids(p_org_id, p_store_ids) end;
  if p_role = 'manager' and cardinality(v_stores) = 0 then
    raise exception 'Invalid branches' using errcode = '22023', hint = 'invalid_stores';
  end if;
  if exists (select 1 from public.org_members m join auth.users u on u.id = m.user_id
             where m.org_id = p_org_id and m.status = 'active' and lower(u.email) = v_email) then
    raise exception 'Already a member' using errcode = '23505', hint = 'already_member';
  end if;
  if exists (select 1 from public.invitations i where i.org_id = p_org_id and i.email = v_email and i.status = 'pending') then
    raise exception 'Already invited' using errcode = '23505', hint = 'invitation_exists';
  end if;
  v_max := private.plan_limit(p_org_id, 'max_users');
  if v_max is not null then
    perform private.lock_plan(p_org_id);
    if private.staff_in_use(p_org_id) + (select count(*) from public.invitations i where i.org_id = p_org_id
                                         and i.status = 'pending' and i.expires_at > now()) >= v_max then
      raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_staff', detail = v_max::text;
    end if;
  end if;

  insert into public.invitations (org_id, email, role, token_hash, expires_at)
  values (p_org_id, v_email, p_role, extensions.digest(v_token, 'sha256'), now() + interval '7 days')
  returning * into v_row;
  insert into public.invitation_stores (invitation_id, store_id, org_id)
  select v_row.id, x, p_org_id from unnest(v_stores) x;
  perform private.staff_audit(p_org_id, 'invitation.create', 'invitations', v_row.id, null,
    jsonb_build_object('email', v_email, 'role', p_role, 'store_ids', to_jsonb(v_stores)));
  return jsonb_build_object('id', v_row.id, 'token', v_token, 'email', v_email, 'expires_at', v_row.expires_at);
end;
$$;

-- A new link (the old one stops working) and a new 7-day window.
create function public.resend_invitation(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
  v_token text := private.random_token(32);
begin
  select * into v_row from public.invitations i where i.id = p_id and i.status = 'pending' for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if (private.staff_actor(v_row.org_id)).role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_row.last_sent_at > now() - interval '1 minute' then
    raise exception 'Too soon' using errcode = 'P0001', hint = 'too_soon';
  end if;
  update public.invitations
  set token_hash = extensions.digest(v_token, 'sha256'), expires_at = now() + interval '7 days',
      sent_count = sent_count + 1, last_sent_at = now()
  where id = p_id;
  perform private.staff_audit(v_row.org_id, 'invitation.resend', 'invitations', v_row.id, null, null);
  return jsonb_build_object('id', v_row.id, 'token', v_token, 'email', v_row.email);
end;
$$;

create function public.revoke_invitation(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
begin
  select * into v_row from public.invitations i where i.id = p_id and i.status = 'pending' for update;
  if not found or (private.staff_actor(v_row.org_id)).role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  update public.invitations set status = 'revoked', revoked_at = now(), revoked_by = auth.uid() where id = p_id;
  perform private.staff_audit(v_row.org_id, 'invitation.revoke', 'invitations', v_row.id, null, null);
end;
$$;

-- What the accept page shows to the holder of the link (signed in).
create function public.get_invitation(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
  v_email text;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_row from public.invitations i where i.token_hash = extensions.digest(coalesce(p_token, ''), 'sha256');
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;
  select lower(u.email) into v_email from auth.users u where u.id = auth.uid();
  return jsonb_build_object(
    'status', case when v_row.status = 'pending' and v_row.expires_at <= now() then 'expired' else v_row.status end,
    'org_name', (select o.name from public.organizations o where o.id = v_row.org_id),
    'role', v_row.role, 'email', v_row.email, 'email_matches', v_email = v_row.email,
    'expires_at', v_row.expires_at);
end;
$$;

-- The signed-in user, whose email is the invited one, joins (or rejoins) the organization.
create function public.accept_invitation(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.invitations%rowtype;
  v_email text;
  v_member public.org_members%rowtype;
  v_stores uuid[];
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_row from public.invitations i
  where i.token_hash = extensions.digest(coalesce(p_token, ''), 'sha256') for update;
  if not found or v_row.status = 'revoked' then
    raise exception 'Invalid invitation' using errcode = '42501', hint = 'invitation_invalid';
  end if;
  if v_row.status = 'accepted' then
    raise exception 'Invitation used' using errcode = '42501', hint = 'invitation_used';
  end if;
  if v_row.expires_at <= now() then
    raise exception 'Invitation expired' using errcode = '42501', hint = 'invitation_expired';
  end if;
  select lower(u.email) into v_email from auth.users u
  where u.id = auth.uid() and coalesce(u.raw_app_meta_data ->> 'kind', '') not in ('staff', 'device');
  if v_email is distinct from v_row.email then
    raise exception 'Wrong account' using errcode = '42501', hint = 'invitation_wrong_account';
  end if;
  -- Proof of the mailbox: this session came from an email link or code, not a password (an account
  -- someone pre-registered with the invitee's address has a password, never the mailbox).
  if not exists (select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]')) a
                 where a ->> 'method' in ('otp', 'magiclink', 'email/signup')) then
    raise exception 'Sign in from the invitation email' using errcode = '42501', hint = 'invitation_reauth';
  end if;
  select coalesce(array_agg(s.store_id), '{}') into v_stores
  from public.invitation_stores s join public.stores st on st.id = s.store_id and st.is_active
  where s.invitation_id = v_row.id;

  select * into v_member from public.org_members m where m.org_id = v_row.org_id and m.user_id = auth.uid() for update;
  if found and v_member.status = 'active' then
    raise exception 'Already a member' using errcode = '23505', hint = 'already_member';
  elsif found then
    update public.org_members set role = v_row.role, status = 'active', deactivated_at = null, deactivated_by = null
    where id = v_member.id returning * into v_member;
  else
    insert into public.org_members (org_id, user_id, role, kind, login)
    values (v_row.org_id, auth.uid(), v_row.role, 'person', 'email')
    returning * into v_member;
  end if;
  perform private.replace_member_stores(v_member, case when v_row.role = 'owner' then '{}'::uuid[] else v_stores end);
  update public.invitations set status = 'accepted', accepted_by = auth.uid(), accepted_at = now() where id = v_row.id;
  perform private.staff_audit(v_row.org_id, 'invitation.accept', 'invitations', v_row.id, null,
    jsonb_build_object('member_id', v_member.id, 'role', v_row.role));
  return jsonb_build_object('org_id', v_row.org_id, 'member_id', v_member.id);
end;
$$;

-- ===========================================================================
-- Ownership transfer: an active manager with an email login becomes owner; the caller becomes a
-- manager of every active branch. The org's name typed back and the owner's PIN confirm it.
-- Returns {ok} or {ok: false, reason} (wrong PIN attempts are kept, so they don't raise).
-- ===========================================================================
create function public.transfer_ownership(p_org_id uuid, p_member_id uuid, p_confirm_name text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_target public.org_members%rowtype;
  v_store_id uuid;
  v_check jsonb;
begin
  if v_actor.role <> 'owner' then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if btrim(coalesce(p_confirm_name, '')) <> (select o.name from public.organizations o where o.id = p_org_id) then
    return jsonb_build_object('ok', false, 'reason', 'confirm_mismatch');
  end if;
  select * into v_target from public.org_members m
  where m.id = p_member_id and m.org_id = p_org_id and m.status = 'active' and m.kind = 'person'
    and m.login = 'email' and m.role = 'manager'
  for update;
  if not found or v_target.id = v_actor.id then
    raise exception 'Not allowed' using errcode = '42501', hint = 'invalid_target';
  end if;
  select s.id into v_store_id from public.stores s where s.org_id = p_org_id and s.is_active order by s.created_at limit 1;
  if v_store_id is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v_check := private.check_approver_pin(v_store_id, v_actor.id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;

  update public.org_members set role = 'owner' where id = v_target.id;
  perform private.replace_member_stores(v_target, '{}');
  update public.org_members set role = 'manager' where id = v_actor.id;
  perform private.replace_member_stores(v_actor,
    (select coalesce(array_agg(s.id), '{}') from public.stores s where s.org_id = p_org_id and s.is_active));
  perform private.staff_audit(p_org_id, 'org.ownership_transfer', 'org_members', v_target.id,
    jsonb_build_object('owner_member_id', v_actor.id), jsonb_build_object('owner_member_id', v_target.id));
  return jsonb_build_object('ok', true);
end;
$$;

-- ===========================================================================
-- A device never acts as itself: it has no key, so every action needs a member's signature.
-- (resolve_actor as in 0015, with kind = 'person' on the unsigned paths.)
-- ===========================================================================
create or replace function private.resolve_actor(p_org_id uuid, p_store_id uuid, p_register_id uuid, p_req jsonb,
                                                 p_message text, p_at timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_member_id uuid;
  v_self uuid;
  v_key private.member_keys%rowtype;
  v_flags text[] := '{}';
begin
  -- retry_sync_failure re-runs a till's payload: unsigned parts belong to who reported it, not the manager.
  v_self := coalesce(nullif(current_setting('pos.retry_reported_by', true), '')::uuid, auth.uid());
  v_member_id := nullif(p_req ->> 'acting_member_id', '')::uuid;
  if v_member_id is null then
    select * into v_member from public.org_members m
    where m.org_id = p_org_id and m.user_id = v_self and m.status = 'active' and m.kind = 'person';
    if not found then
      raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
    end if;
    return jsonb_build_object('user_id', v_member.user_id, 'member_id', v_member.id, 'role', v_member.role,
                              'flags', to_jsonb(v_flags));
  end if;

  select * into v_member from public.org_members m where m.id = v_member_id and m.org_id = p_org_id;
  if found and v_member.user_id = v_self and v_member.status = 'active' and v_member.kind = 'person' then
    return jsonb_build_object('user_id', v_member.user_id, 'member_id', v_member.id, 'role', v_member.role,
                              'flags', to_jsonb(v_flags));
  end if;

  v_key := private.verify_proof(p_org_id, v_member_id, nullif(p_req ->> 'acting_key_id', '')::uuid, p_message,
                                p_req ->> 'member_proof', coalesce(p_at, now()), p_register_id);
  if v_key.key_id is null then
    raise exception 'Invalid signature' using errcode = '42501', hint = 'bad_proof';
  end if;
  if v_key.revoked_at is not null then
    v_flags := array_append(v_flags, 'revoked_key');
  end if;
  if v_member.id is null or v_member.status <> 'active'
     or not private.member_can_access_store(v_member.id, p_store_id) then
    v_flags := array_append(v_flags, 'member_inactive');
  end if;
  return jsonb_build_object(
    'user_id', v_key.user_id, 'member_id', v_member_id,
    -- The lower of the key's role and the member's role now (a removed or disabled member is a
    -- cashier): a key made as cashier never signs with a manager's rights after a promotion.
    'role', case
      when v_member.status is distinct from 'active' or v_key.role = 'cashier' or v_member.role = 'cashier' then 'cashier'
      when v_key.role = 'manager' or v_member.role = 'manager' then 'manager'
      else 'owner' end,
    'flags', to_jsonb(v_flags));
end;
$$;

-- ===========================================================================
-- Keys from a PIN someone else set never sign (verify_proof as in 0015, plus provisional).
-- ===========================================================================
create or replace function private.verify_proof(p_org_id uuid, p_member_id uuid, p_key_id uuid, p_message text,
                                                p_proof text, p_at timestamptz, p_register_id uuid)
returns private.member_keys
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_key private.member_keys%rowtype;
begin
  if p_key_id is null or p_proof is null or p_member_id is null then
    return null;
  end if;
  select * into v_key from private.member_keys k
  where k.key_id = p_key_id and k.org_id = p_org_id and k.member_id = p_member_id;
  -- A revoked key still covers what it signed before revocation, for a week (a till offline that
  -- long syncs late); after that, an owner re-enters the sale by hand.
  if not found or v_key.provisional or (v_key.revoked_at is not null
                   and (v_key.revoked_at <= p_at or v_key.revoked_at < now() - interval '7 days')) then
    return null;
  end if;
  -- A till-enrolled key signs only for its register; an owner's or manager's own key never signs.
  if (v_key.register_id is not null and v_key.register_id is distinct from p_register_id)
     or (v_key.register_id is null and v_key.role in ('owner', 'manager')) then
    return null;
  end if;
  if encode(extensions.hmac(convert_to(p_message, 'UTF8'), v_key.secret, 'sha256'), 'hex') <> lower(p_proof) then
    return null;
  end if;
  return v_key;
end;
$$;

-- A paired device claims only its own register (claim_register as in 0015, kept as v1).
alter function public.claim_register(uuid, uuid, boolean) set schema private;
alter function private.claim_register(uuid, uuid, boolean) rename to claim_register_v1;
revoke all on function private.claim_register_v1(uuid, uuid, boolean) from public, anon, authenticated;

create function public.claim_register(p_register_id uuid, p_device_id uuid, p_force boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.device_may_use(p_register_id) then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  return private.claim_register_v1(p_register_id, p_device_id, p_force);
end;
$$;

-- Enrollment on a till: never with a PIN someone else set (it would give the setter a working
-- approver key), and only on a paired device's own register (enroll_till_key as in 0015, kept as v1).
alter function public.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) set schema private;
alter function private.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) rename to enroll_till_key_v1;
revoke all on function private.enroll_till_key_v1(uuid, uuid, uuid, text, text, jsonb) from public, anon, authenticated;

create function public.enroll_till_key(p_register_id uuid, p_device_id uuid, p_member_id uuid, p_pin text,
                                       p_secret text, p_wrapped jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.device_may_use(p_register_id) then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  if exists (select 1 from public.member_pins mp where mp.member_id = p_member_id and mp.must_change) then
    return jsonb_build_object('ok', false, 'reason', 'must_change');
  end if;
  return private.enroll_till_key_v1(p_register_id, p_device_id, p_member_id, p_pin, p_secret, p_wrapped);
end;
$$;

-- ===========================================================================
-- pos_sync_pull v3: v2 (kept as private.pos_sync_pull_v2) with members limited to people, and
-- each member's must_change (the till asks for a new PIN before that member sells).
-- ===========================================================================
alter function public.pos_sync_pull(uuid, text, text, jsonb, integer) set schema private;
alter function private.pos_sync_pull(uuid, text, text, jsonb, integer) rename to pos_sync_pull_v2;
revoke all on function private.pos_sync_pull_v2(uuid, text, text, jsonb, integer) from public, anon, authenticated;

create function public.pos_sync_pull(p_register_id uuid, p_since text, p_upper text, p_after jsonb,
                                     p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_register public.registers%rowtype;
begin
  if not private.device_may_use(p_register_id) then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  v_result := private.pos_sync_pull_v2(p_register_id, p_since, p_upper, p_after, p_limit);
  select * into v_register from public.registers r where r.id = p_register_id;
  return v_result || jsonb_build_object(
    'members', (select coalesce(jsonb_agg(jsonb_build_object(
                  'member_id', m.id, 'user_id', m.user_id, 'name', nullif(btrim(pr.full_name), ''), 'role', m.role,
                  'key_id', k.key_id, 'wrapped', k.wrapped, 'must_change', coalesce(mp.must_change, false))
                  order by m.role, pr.full_name), '[]')
                from public.org_members m
                left join public.profiles pr on pr.id = m.user_id
                left join public.member_pins mp on mp.member_id = m.id
                -- Only cashiers' own keys travel: never an owner's or manager's (see member_keys).
                left join private.member_keys k on k.member_id = m.id and k.revoked_at is null
                  and k.register_id is null and m.role = 'cashier'
                where m.org_id = v_register.org_id and m.status = 'active' and m.kind = 'person'
                  and private.member_can_access_store(m.id, v_register.store_id)));
end;
$$;

-- Has the caller been removed from an organization (and belongs to none now)? The app then says so
-- instead of offering to start a new organization.
create function public.my_access_removed()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.org_members m where m.user_id = auth.uid() and m.status = 'disabled')
     and not exists (select 1 from public.org_members m where m.user_id = auth.uid() and m.status = 'active');
$$;

-- ===========================================================================
-- Screens
-- ===========================================================================
-- Staff list: owners see every person; managers see the people of their branches (and owners).
-- Emails come from auth (members can't read auth.users); PIN-only staff have none.
create function public.staff_list(p_org_id uuid)
returns table (member_id uuid, user_id uuid, name text, phone text, email text, role public.org_role, login text,
               status public.member_status, store_ids uuid[], has_pin boolean, must_change boolean,
               deactivated_at timestamptz, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor public.org_members%rowtype := private.staff_actor(p_org_id);
  v_mine uuid[] := private.member_store_ids(v_actor.id);
begin
  return query
  select m.id, m.user_id, nullif(btrim(p.full_name), ''), p.phone,
         case when m.login = 'email' then u.email::text end, m.role, m.login, m.status,
         private.member_store_ids(m.id), mp.member_id is not null, coalesce(mp.must_change, false),
         m.deactivated_at, m.created_at
  from public.org_members m
  join public.profiles p on p.id = m.user_id
  join auth.users u on u.id = m.user_id
  left join public.member_pins mp on mp.member_id = m.id
  where m.org_id = p_org_id and m.kind = 'person'
    and (v_actor.role = 'owner' or m.role = 'owner' or m.id = v_actor.id or private.member_store_ids(m.id) && v_mine)
  order by m.status, m.role, p.full_name;
end;
$$;

-- Paired devices of a branch (owners/managers), with the register they hold and their sync health.
create function public.store_devices(p_store_id uuid)
returns table (member_id uuid, status public.member_status, register_id uuid, register_name text,
               paired_at timestamptz, last_seen_at timestamptz, pending_count integer, failed_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_store_id is null or p_store_id not in (select private.user_store_ids('{owner,manager}')) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return query
  select m.id, m.status, r.id, r.name, m.created_at, d.last_seen_at, coalesce(d.pending_count, 0), coalesce(d.failed_count, 0)
  from public.org_members m
  join public.member_stores ms on ms.member_id = m.id and ms.store_id = p_store_id
  left join lateral (select * from public.register_devices x where x.claimed_by = m.user_id
                     order by x.released_at nulls first, x.last_seen_at desc nulls last limit 1) d on true
  left join public.registers r on r.id = coalesce(
    (select r2.id from public.registers r2 where r2.paired_member_id = m.id), d.register_id)
  where m.kind = 'device'
  order by m.status, m.created_at desc;
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.add_staff(uuid, uuid, text, text, public.org_role, uuid[], text, text, jsonb) from public, anon;
revoke all on function public.update_staff(uuid, text, text, public.org_role, uuid[]) from public, anon;
revoke all on function public.set_staff_status(uuid, boolean) from public, anon;
revoke all on function public.reset_staff_pin(uuid, text, text, jsonb) from public, anon;
revoke all on function public.change_pin_on_till(uuid, uuid, uuid, text, text, text, jsonb) from public, anon;
revoke all on function public.create_pairing_code(uuid, uuid, text, text) from public, anon;
revoke all on function public.revoke_pairing_code(uuid) from public, anon;
revoke all on function public.redeem_pairing_code(text, uuid, text) from public, anon, authenticated;
revoke all on function public.unpair_device(uuid, boolean) from public, anon;
revoke all on function public.create_invitation(uuid, text, public.org_role, uuid[]) from public, anon;
revoke all on function public.resend_invitation(uuid) from public, anon;
revoke all on function public.revoke_invitation(uuid) from public, anon;
revoke all on function public.get_invitation(text) from public, anon;
revoke all on function public.accept_invitation(text) from public, anon;
revoke all on function public.transfer_ownership(uuid, uuid, text, text) from public, anon;
revoke all on function public.pos_sync_pull(uuid, text, text, jsonb, integer) from public, anon;
revoke all on function public.my_access_removed() from public, anon;
revoke all on function public.pairing_precheck(text, text) from public, anon, authenticated;
revoke all on function public.claim_register(uuid, uuid, boolean) from public, anon;
revoke all on function public.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) from public, anon;
revoke all on function public.staff_list(uuid) from public, anon;
revoke all on function public.store_devices(uuid) from public, anon;

grant execute on function public.add_staff(uuid, uuid, text, text, public.org_role, uuid[], text, text, jsonb) to authenticated;
grant execute on function public.update_staff(uuid, text, text, public.org_role, uuid[]) to authenticated;
grant execute on function public.set_staff_status(uuid, boolean) to authenticated;
grant execute on function public.reset_staff_pin(uuid, text, text, jsonb) to authenticated;
grant execute on function public.change_pin_on_till(uuid, uuid, uuid, text, text, text, jsonb) to authenticated;
grant execute on function public.create_pairing_code(uuid, uuid, text, text) to authenticated;
grant execute on function public.revoke_pairing_code(uuid) to authenticated;
grant execute on function public.redeem_pairing_code(text, uuid, text) to service_role;
grant execute on function public.unpair_device(uuid, boolean) to authenticated;
grant execute on function public.create_invitation(uuid, text, public.org_role, uuid[]) to authenticated;
grant execute on function public.resend_invitation(uuid) to authenticated;
grant execute on function public.revoke_invitation(uuid) to authenticated;
grant execute on function public.get_invitation(text) to authenticated;
grant execute on function public.accept_invitation(text) to authenticated;
grant execute on function public.transfer_ownership(uuid, uuid, text, text) to authenticated;
grant execute on function public.pos_sync_pull(uuid, text, text, jsonb, integer) to authenticated;
grant execute on function public.my_access_removed() to authenticated;
grant execute on function public.pairing_precheck(text, text) to service_role;
grant execute on function public.claim_register(uuid, uuid, boolean) to authenticated;
grant execute on function public.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) to authenticated;
grant execute on function public.staff_list(uuid) to authenticated;
grant execute on function public.store_devices(uuid) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
revoke all on function private.pos_sync_pull_v2(uuid, text, text, jsonb, integer) from authenticated;
revoke all on function private.claim_register_v1(uuid, uuid, boolean) from authenticated;
revoke all on function private.enroll_till_key_v1(uuid, uuid, uuid, text, text, jsonb) from authenticated;
