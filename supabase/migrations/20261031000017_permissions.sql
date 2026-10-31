-- 0017 Phase 5: permission matrix per role, editable by the owner.
--   * role_permissions: one row per (org, role). Each permission is allow / approve (an owner or
--     manager approves it) / deny. Money limits turn "allow" into "approve" above them.
--   * The owner row is fixed at full rights (an owner can't lock themselves out).
--   * private.require_permission: the one check every Phase 5 RPC runs (never the UI).
--   * Approvals generalised: discount_approvals.kind, request_approval (online, server PIN check),
--     or signed on the till ("approve|<kind>|<subject>|<amount>", capped by the offline limits).
--   * Org settings for shifts and returns.

create type public.permission_level as enum ('allow', 'approve', 'deny');

-- ===========================================================================
-- Org settings
-- ===========================================================================
alter table public.organizations
  -- |counted − expected| above this needs an owner/manager approval to close a shift.
  add column shift_variance_threshold bigint not null default 2000 check (shift_variance_threshold between 0 and 100000000),
  -- Returns after this many days (and returns without a receipt) need return_no_receipt.
  add column return_window_days integer not null default 14 check (return_window_days between 0 and 3650);

-- ===========================================================================
-- role_permissions
-- ===========================================================================
create table public.role_permissions (
  id uuid not null default gen_random_uuid() unique,
  org_id uuid not null references public.organizations (id),
  role public.org_role not null,
  max_discount_bp integer not null default 10000 check (max_discount_bp between 0 and 10000),
  refund public.permission_level not null default 'allow',
  refund_limit bigint check (refund_limit >= 0),
  return_no_receipt public.permission_level not null default 'allow',
  void_line public.permission_level not null default 'allow',
  void_cart public.permission_level not null default 'allow',
  price_override public.permission_level not null default 'allow',
  no_sale public.permission_level not null default 'allow',
  reprint public.permission_level not null default 'allow',
  view_shift_totals public.permission_level not null default 'allow',
  cash_movement public.permission_level not null default 'allow',
  cash_movement_limit bigint check (cash_movement_limit >= 0),
  updated_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, role),
  check (role <> 'owner' or (
    max_discount_bp = 10000 and refund = 'allow' and refund_limit is null and return_no_receipt = 'allow'
    and void_line = 'allow' and void_cart = 'allow' and price_override = 'allow' and no_sale = 'allow'
    and reprint = 'allow' and view_shift_totals = 'allow' and cash_movement = 'allow' and cash_movement_limit is null))
);

create function private.default_role_permissions(p_org_id uuid, p_cashier_discount_bp integer)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.role_permissions (org_id, role) values (p_org_id, 'owner'), (p_org_id, 'manager')
  on conflict do nothing;
  insert into public.role_permissions (
    org_id, role, max_discount_bp, refund, refund_limit, return_no_receipt, void_line, void_cart, price_override,
    no_sale, reprint, view_shift_totals, cash_movement, cash_movement_limit)
  values (p_org_id, 'cashier', p_cashier_discount_bp, 'approve', 0, 'approve', 'allow', 'approve', 'deny',
          'approve', 'allow', 'deny', 'allow', 20000)
  on conflict do nothing;
$$;

select private.default_role_permissions(o.id, o.max_cashier_discount_bp) from public.organizations o;

create function private.organizations_default_permissions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.default_role_permissions(new.id, new.max_cashier_discount_bp);
  return null;
end;
$$;

create trigger default_permissions after insert on public.organizations
  for each row execute function private.organizations_default_permissions();

create trigger set_updated_at before update on public.role_permissions
  for each row execute function private.set_updated_at();
create trigger protect_identity_columns before update on public.role_permissions
  for each row execute function private.protect_identity_columns();
create trigger audit_row_change after insert or update or delete on public.role_permissions
  for each row execute function private.audit_row_change();
create trigger prevent_delete before delete on public.role_permissions
  for each row execute function private.prevent_delete();

alter table public.role_permissions enable row level security;
alter table public.role_permissions force row level security;
revoke all on public.role_permissions from anon;
revoke insert, update, delete, truncate, trigger, references on public.role_permissions from authenticated;
create policy role_permissions_select on public.role_permissions for select to authenticated
  using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));

-- ===========================================================================
-- Lookups. Keys are the column names. The owner always has every right.
-- ===========================================================================
create function private.permission_keys()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['refund', 'return_no_receipt', 'void_line', 'void_cart', 'price_override', 'no_sale', 'reprint',
               'view_shift_totals', 'cash_movement'];
$$;

create function private.role_permission(p_org_id uuid, p_role text, p_key text)
returns public.permission_level
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.role_permissions%rowtype;
begin
  if p_role = 'owner' then
    return 'allow';
  end if;
  select * into v from public.role_permissions r where r.org_id = p_org_id and r.role = p_role::public.org_role;
  if not found then
    return 'deny';
  end if;
  return case p_key
    when 'refund' then v.refund
    when 'return_no_receipt' then v.return_no_receipt
    when 'void_line' then v.void_line
    when 'void_cart' then v.void_cart
    when 'price_override' then v.price_override
    when 'no_sale' then v.no_sale
    when 'reprint' then v.reprint
    when 'view_shift_totals' then v.view_shift_totals
    when 'cash_movement' then v.cash_movement
    else 'deny' end;
end;
$$;

-- The amount above which "allow" needs an approval (null: no limit).
create function private.role_limit(p_org_id uuid, p_role text, p_key text)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select case when p_role = 'owner' then null
              when p_key = 'refund' then r.refund_limit
              when p_key = 'cash_movement' then r.cash_movement_limit end
  from public.role_permissions r where r.org_id = p_org_id and r.role = p_role::public.org_role;
$$;

-- 'allow' | 'approve' | 'deny' for an action worth p_amount (piasters, or 0).
create function private.permission_for(p_org_id uuid, p_role text, p_key text, p_amount bigint)
returns public.permission_level
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_level public.permission_level := private.role_permission(p_org_id, p_role, p_key);
  v_limit bigint;
begin
  if v_level = 'allow' then
    v_limit := private.role_limit(p_org_id, p_role, p_key);
    if v_limit is not null and coalesce(p_amount, 0) > v_limit then
      return 'approve';
    end if;
  end if;
  return v_level;
end;
$$;

-- Can this user approve p_key for p_amount? Owners always; managers when their own row allows it
-- outright. An approver who has left since signing (p_signed: a till key made as owner/manager)
-- counts as a manager; an online approval needs an active approver.
create function private.approver_allows(p_org_id uuid, p_approver_user_id uuid, p_key text, p_amount bigint,
                                        p_signed boolean default true)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text;
begin
  select m.role::text into v_role from public.org_members m
  where m.org_id = p_org_id and m.user_id = p_approver_user_id and m.status = 'active';
  if v_role is null then
    if not p_signed then
      return false;
    end if;
    v_role := 'manager';
  end if;
  if v_role = 'cashier' then
    return false;
  end if;
  return p_key is null or private.permission_for(p_org_id, v_role, p_key, p_amount) = 'allow';
end;
$$;

-- ===========================================================================
-- Approvals: one table for every kind. order_client_uuid is the approval's subject (the cart,
-- return, shift, movement or event it is for). Kinds are permission keys, plus discount/variance.
-- ===========================================================================
alter table public.discount_approvals
  add column kind text not null default 'discount'
    check (kind in ('discount', 'variance', 'refund', 'return_no_receipt', 'void_line', 'void_cart', 'price_override',
                    'no_sale', 'reprint', 'view_shift_totals', 'cash_movement')),
  drop constraint discount_approvals_approved_amount_check,
  add constraint discount_approvals_approved_amount_check check (approved_amount >= 0),
  -- What else the approval is bound to besides kind, subject and amount (a refund's "cash" or
  -- "original" destination): the approver approves exactly that.
  add column binding text check (char_length(binding) <= 50);
create index discount_approvals_subject_idx on public.discount_approvals (order_client_uuid, kind);

-- An action that needs p_key for p_amount, done by p_actor (resolve_actor's {user_id, role}).
--   allow   → null
--   deny    → raises not_permitted
--   approve → p_req.approval_id (online, server PIN check, unused, < 24 h) or p_req.approval
--             {approver_member_id, key_id, amount, proof} signed on the till over
--             "approve|<kind>|<subject>|<amount>[|<binding>]" (amount ≤ org max_offline_approval_amount);
--             else raises approval_required. The approver must hold the right outright.
-- p_bind: what else the approval must say (e.g. a refund's destination); an approval given for
-- something else doesn't count.
-- Returns {approved_by, offline} when an approval was used.
create function private.require_permission(p_org_id uuid, p_store_id uuid, p_register_id uuid, p_actor jsonb,
                                           p_key text, p_amount bigint, p_subject uuid, p_req jsonb, p_at timestamptz,
                                           p_bind text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_level public.permission_level;
  v_amount bigint := greatest(coalesce(p_amount, 0), 0);
  v_approval public.discount_approvals%rowtype;
  v_signed jsonb := p_req -> 'approval';
  v_approved_by uuid;
  v_cap bigint;
begin
  v_level := private.permission_for(p_org_id, p_actor ->> 'role', p_key, v_amount);
  if v_level = 'allow' then
    return null;
  end if;
  if v_level = 'deny' then
    raise exception 'Not permitted' using errcode = '42501', hint = 'not_permitted',
      detail = jsonb_build_object('permission', p_key)::text;
  end if;

  if nullif(p_req ->> 'approval_id', '') is not null then
    select * into v_approval from public.discount_approvals a
    where a.id = (p_req ->> 'approval_id')::uuid and a.org_id = p_org_id and a.store_id = p_store_id
      and a.kind = p_key and a.order_client_uuid = p_subject
      and a.requested_by in (auth.uid(), (p_actor ->> 'user_id')::uuid)
      and a.used_at is null and a.created_at > now() - interval '24 hours' and a.approved_amount >= v_amount
      and a.binding is not distinct from p_bind
    for update;
    if not found or not private.approver_allows(p_org_id, v_approval.approved_by, p_key, v_amount, false) then
      raise exception 'Needs manager approval' using errcode = 'P0001', hint = 'approval_required',
        detail = jsonb_build_object('permission', p_key)::text;
    end if;
    update public.discount_approvals set used_at = now() where id = v_approval.id;
    return jsonb_build_object('approved_by', v_approval.approved_by, 'offline', false);
  end if;

  select o.max_offline_approval_amount into v_cap from public.organizations o where o.id = p_org_id;
  if jsonb_typeof(v_signed -> 'amount') is distinct from 'number'
     or (v_signed ->> 'amount')::numeric <> trunc((v_signed ->> 'amount')::numeric)
     or (v_signed ->> 'amount')::numeric < v_amount or v_amount > v_cap then
    raise exception 'Needs manager approval' using errcode = 'P0001', hint = 'approval_required',
      detail = jsonb_build_object('permission', p_key)::text;
  end if;
  v_approved_by := private.verify_approval(p_org_id, p_store_id, p_register_id, v_signed,
    format('approve|%s|%s|%s', p_key, p_subject, v_signed ->> 'amount') || coalesce('|' || p_bind, ''), p_at);
  if v_approved_by is null or not private.approver_allows(p_org_id, v_approved_by, p_key, v_amount) then
    raise exception 'Needs manager approval' using errcode = 'P0001', hint = 'approval_required',
      detail = jsonb_build_object('permission', p_key)::text;
  end if;
  insert into public.discount_approvals (
    org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at, used_at, kind, binding)
  values (p_org_id, p_store_id, p_subject, (p_actor ->> 'user_id')::uuid, v_approved_by,
          (v_signed ->> 'amount')::bigint, now(), now(), p_key, p_bind);
  return jsonb_build_object('approved_by', v_approved_by, 'offline', true);
end;
$$;

-- ===========================================================================
-- Online approval for any kind (server PIN check, same throttle as discounts).
-- ===========================================================================
create function public.request_approval(p_store_id uuid, p_kind text, p_subject uuid, p_approver_member_id uuid,
                                        p_pin text, p_amount bigint, p_binding text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_check jsonb;
  v_id uuid;
begin
  if p_subject is null or p_amount is null or p_amount < 0 or p_amount > 100000000000
     or p_kind is null or not (p_kind = any (private.permission_keys() || array['discount', 'variance']))
     or char_length(p_binding) > 50 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_check := private.check_approver_pin(p_store_id, p_approver_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;
  if p_kind = any (private.permission_keys())
     and not private.approver_allows((v_check ->> 'org_id')::uuid, (v_check ->> 'approver_user_id')::uuid, p_kind, p_amount, false) then
    return jsonb_build_object('ok', false, 'reason', 'not_approver');
  end if;

  insert into public.discount_approvals (
    org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at, kind, binding)
  values ((v_check ->> 'org_id')::uuid, p_store_id, p_subject, auth.uid(),
          (v_check ->> 'approver_user_id')::uuid, p_amount, now() + interval '10 minutes', p_kind, p_binding)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'approval_id', v_id);
end;
$$;

-- ===========================================================================
-- Owner screen: manager + cashier rows and the shift/return settings, saved together.
-- p_roles = {"manager": {...}, "cashier": {...}} with any of the role_permissions columns.
-- ===========================================================================
create function public.save_permissions(p_org_id uuid, p_roles jsonb, p_settings jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
  v jsonb;
begin
  if not private.has_role(p_org_id, 'owner') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if jsonb_typeof(coalesce(p_roles, '{}')) <> 'object' or jsonb_typeof(coalesce(p_settings, '{}')) <> 'object' then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;

  begin
    for v_role, v in select key, value from jsonb_each(coalesce(p_roles, '{}')) loop
      if v_role not in ('manager', 'cashier') or jsonb_typeof(v) <> 'object' then
        raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
      end if;
      update public.role_permissions r set
        max_discount_bp = coalesce((v ->> 'max_discount_bp')::integer, r.max_discount_bp),
        refund = coalesce((v ->> 'refund')::public.permission_level, r.refund),
        refund_limit = case when v ? 'refund_limit' then (v ->> 'refund_limit')::bigint else r.refund_limit end,
        return_no_receipt = coalesce((v ->> 'return_no_receipt')::public.permission_level, r.return_no_receipt),
        void_line = coalesce((v ->> 'void_line')::public.permission_level, r.void_line),
        void_cart = coalesce((v ->> 'void_cart')::public.permission_level, r.void_cart),
        price_override = coalesce((v ->> 'price_override')::public.permission_level, r.price_override),
        no_sale = coalesce((v ->> 'no_sale')::public.permission_level, r.no_sale),
        reprint = coalesce((v ->> 'reprint')::public.permission_level, r.reprint),
        view_shift_totals = coalesce((v ->> 'view_shift_totals')::public.permission_level, r.view_shift_totals),
        cash_movement = coalesce((v ->> 'cash_movement')::public.permission_level, r.cash_movement),
        cash_movement_limit = case when v ? 'cash_movement_limit' then (v ->> 'cash_movement_limit')::bigint
                                   else r.cash_movement_limit end,
        updated_by = auth.uid()
      where r.org_id = p_org_id and r.role = v_role::public.org_role;
    end loop;

    update public.organizations o set
      shift_variance_threshold = coalesce((p_settings ->> 'shift_variance_threshold')::bigint, o.shift_variance_threshold),
      return_window_days = coalesce((p_settings ->> 'return_window_days')::integer, o.return_window_days)
    where o.id = p_org_id and p_settings <> '{}';
  exception
    when invalid_text_representation or numeric_value_out_of_range or check_violation then
      raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end;
end;
$$;

revoke all on function public.request_approval(uuid, text, uuid, uuid, text, bigint, text) from public, anon;
grant execute on function public.request_approval(uuid, text, uuid, uuid, text, bigint, text) to authenticated;
revoke all on function public.save_permissions(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.save_permissions(uuid, jsonb, jsonb) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
