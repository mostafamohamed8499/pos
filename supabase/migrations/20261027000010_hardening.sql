-- 0010 Hardening after security review:
--   * identity/tenant columns are immutable (no moving rows between orgs/branches)
--   * no direct member injection until invitations exist
--   * cashiers can't falsify shifts or write into closed/foreign orders
--   * one-org-per-owner check is race-free

-- ---------------------------------------------------------------------------
-- Immutable identity columns. RLS WITH CHECK alone can't stop an UPDATE that
-- rewrites org_id/store_id, because the helper sets are read from the pre-update
-- snapshot. Applies to every role, including service_role.
-- ---------------------------------------------------------------------------
create function private.protect_identity_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old jsonb := to_jsonb(old);
  v_new jsonb := to_jsonb(new);
  k text;
begin
  foreach k in array array[
    'org_id', 'store_id', 'user_id', 'member_id', 'created_by', 'opened_by',
    'client_uuid', 'order_id', 'return_id', 'order_item_id'
  ] loop
    if v_old ? k and (v_old -> k) is distinct from (v_new -> k) then
      raise exception 'Column %.% cannot be changed', tg_table_name, k using errcode = 'P0001';
    end if;
  end loop;
  return new;
end;
$$;

do $$
declare
  t text;
begin
  for t in
    select c.table_name
    from information_schema.columns c
    join information_schema.tables tb
      on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    where c.table_schema = 'public' and c.column_name = 'org_id'
      and c.table_name not in ('audit_log', 'inventory_movements') -- already fully immutable
  loop
    execute format(
      'create trigger protect_identity_columns before update on public.%I
         for each row execute function private.protect_identity_columns()', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Members: no direct inserts until the invite/accept flow (Phase 5).
-- Members are added only by create_organization (owner) or by SQL for now.
-- ---------------------------------------------------------------------------
drop policy org_members_insert on public.org_members;

-- ---------------------------------------------------------------------------
-- Stores: also pin org_id in the WITH CHECK (defence in depth).
-- ---------------------------------------------------------------------------
drop policy stores_update on public.stores;
create policy stores_update on public.stores for update to authenticated
  using (id in (select private.user_store_ids('{owner,manager}')))
  with check (
    id in (select private.user_store_ids('{owner,manager}'))
    and org_id in (select private.user_org_ids('{owner,manager}'))
  );

-- ---------------------------------------------------------------------------
-- Shifts: a cashier may only touch their own OPEN shift, may close it only as
-- themselves, and can never set opening/expected cash. Managers/owners and
-- security-definer RPCs (current_user <> 'authenticated') are not restricted here.
-- ---------------------------------------------------------------------------
drop policy shifts_update on public.shifts;
create policy shifts_update on public.shifts for update to authenticated
  using (
    (opened_by = (select auth.uid()) and status = 'open' and store_id in (select private.user_store_ids()))
    or store_id in (select private.user_store_ids('{owner,manager}'))
  )
  with check (
    (opened_by = (select auth.uid()) and store_id in (select private.user_store_ids()))
    or store_id in (select private.user_store_ids('{owner,manager}'))
  );

create function private.guard_shift_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user <> 'authenticated'
     or new.store_id in (select private.user_store_ids('{owner,manager}')) then
    return new;
  end if;

  if new.opening_cash is distinct from old.opening_cash
     or new.opened_at is distinct from old.opened_at
     or new.expected_cash is distinct from old.expected_cash then
    raise exception 'Opening and expected cash are set by the system' using errcode = 'P0001';
  end if;

  if new.status = 'closed' and new.closed_by is distinct from auth.uid() then
    raise exception 'A shift can only be closed by the signed-in user' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

create trigger guard_shift_update before update on public.shifts
  for each row execute function private.guard_shift_update();

-- ---------------------------------------------------------------------------
-- Orders, lines, payments: direct inserts only build an OPEN order that the
-- caller created (or one in a branch they manage). Completing/voiding goes
-- through managers now and the complete_order RPC in Phase 3.
-- ---------------------------------------------------------------------------
drop policy orders_insert on public.orders;
create policy orders_insert on public.orders for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and created_by = (select auth.uid())
    and status = 'open'
    and completed_at is null
    and voided_at is null
    and voided_by is null
  );

create function private.can_write_order(p_order_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.orders o
    where o.id = p_order_id
      and o.status = 'open'
      and (
        (o.created_by = (select auth.uid()) and o.store_id in (select private.user_store_ids()))
        or o.store_id in (select private.user_store_ids('{owner,manager}'))
      )
  );
$$;

drop policy order_items_insert on public.order_items;
create policy order_items_insert on public.order_items for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and private.can_write_order(order_id)
  );

drop policy payments_insert on public.payments;
create policy payments_insert on public.payments for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and created_by = (select auth.uid())
    and (
      (kind = 'sale' and private.can_write_order(order_id))
      or (kind = 'refund' and store_id in (select private.user_store_ids('{owner,manager}')))
    )
  );

-- ---------------------------------------------------------------------------
-- create_organization: race-free one-org-per-owner, counting active owners only.
-- ---------------------------------------------------------------------------
create or replace function public.create_organization(
  p_org_name text,
  p_store_name text,
  p_store_phone text default null,
  p_store_address text default null,
  p_locale text default 'ar'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  v_store_id uuid;
  v_plan public.plans%rowtype;
  v_locale text := case when p_locale = 'en' then 'en' else 'ar' end;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  -- Serialize concurrent onboarding calls from the same user.
  perform pg_advisory_xact_lock(hashtextextended('create_organization:' || v_user_id::text, 0));

  if exists (
    select 1 from public.org_members m
    where m.user_id = v_user_id and m.role = 'owner' and m.status = 'active'
  ) then
    raise exception 'User already owns an organization' using errcode = 'P0001', hint = 'already_has_organization';
  end if;

  select * into v_plan from public.plans where is_default and is_active limit 1;
  if not found then
    raise exception 'No default plan configured' using errcode = 'P0001';
  end if;

  insert into public.organizations (name, slug, default_locale, created_by)
  values (
    btrim(p_org_name),
    'org-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
    v_locale,
    v_user_id
  )
  returning id into v_org_id;

  insert into public.org_members (org_id, user_id, role)
  values (v_org_id, v_user_id, 'owner');

  insert into public.stores (org_id, name, code, phone, address)
  values (v_org_id, btrim(p_store_name), 'MAIN', nullif(btrim(p_store_phone), ''), nullif(btrim(p_store_address), ''))
  returning id into v_store_id;

  insert into public.registers (org_id, store_id, name, code)
  values (v_org_id, v_store_id, case when v_locale = 'en' then 'Register 1' else 'كاشير 1' end, 'R1');

  insert into public.subscriptions (org_id, plan_id, status, trial_ends_at)
  values (v_org_id, v_plan.id, 'trialing', now() + make_interval(days => v_plan.trial_days));

  update public.profiles set preferred_locale = v_locale where id = v_user_id;

  return v_org_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Index for org-level RLS on customers (the existing one is partial on phone).
-- ---------------------------------------------------------------------------
create index customers_org_id_idx on public.customers (org_id);

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
