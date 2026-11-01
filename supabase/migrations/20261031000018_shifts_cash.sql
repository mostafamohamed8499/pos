-- 0018 Phase 5: shift close and cash management.
--   * one shift = one cashier's drawer (cashier_member_id); a handover closes it
--   * close_shift: blind count by denomination, the server computes expected cash at sync,
--     variance above the org threshold needs an owner/manager approval (or stays pending)
--   * cash_movements: pay-in / pay-out / expense ledger, signed, limited by the permission matrix
--   * shifts are written only by open_shift / close_shift / approve_shift_variance now
--
-- Drawer math (src/lib/shift-math.ts is identical; both tests share the vectors):
--   expected = opening + cash sales − cash refunds + pay-ins − pay-outs − expenses
--   variance = counted − expected

-- ===========================================================================
-- Schema
-- ===========================================================================
alter table public.shifts
  add column cashier_member_id uuid,
  add column close_client_uuid uuid unique,
  add column counted_breakdown jsonb,
  add column close_summary jsonb,
  add column terminal_totals jsonb,
  add column variance_status text check (variance_status in ('ok', 'approved', 'pending')),
  add column variance_approved_by uuid references auth.users (id),
  add column variance_approved_at timestamptz,
  add column closed_offline boolean not null default false,
  -- Z-report number: {STORE}-{REGISTER}-Z{seq}, per register, chosen by the device that closed it.
  add column z_seq bigint check (z_seq between 1 and 999999999),
  add column z_number text,
  add foreign key (cashier_member_id, org_id) references public.org_members (id, org_id),
  -- A drawer can be paid out below zero; the expected amount says so.
  drop constraint shifts_expected_cash_check;
create index shifts_cashier_idx on public.shifts (cashier_member_id, opened_at desc);
create index shifts_register_z_idx on public.shifts (register_id, z_seq);

alter table public.register_counters
  add column last_z_seq bigint not null default 0 check (last_z_seq >= 0);

create function private.z_number(p_store_code text, p_register_code text, p_seq bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select p_store_code || '-' || p_register_code || '-Z'
         || case when p_seq < 1000000 then lpad(p_seq::text, 6, '0') else p_seq::text end;
$$;

update public.shifts s set cashier_member_id = m.id
from public.org_members m where m.org_id = s.org_id and m.user_id = s.opened_by;

alter table public.sync_flags drop constraint sync_flags_kind_check;
alter table public.sync_flags add constraint sync_flags_kind_check check (kind in (
  'negative_stock', 'price_differs', 'inactive_item', 'inactive_customer', 'late_shift',
  'receipt_number_conflict', 'offline_approval', 'member_inactive', 'revoked_key', 'approver_inactive',
  'variance_pending', 'closed_by_other', 'other_cashier'));

create table public.cash_movements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  shift_id uuid not null,
  client_uuid uuid not null unique,
  kind text not null check (kind in ('pay_in', 'pay_out', 'expense')),
  amount bigint not null check (amount > 0 and amount <= 100000000000),
  reason text not null check (char_length(btrim(reason)) between 1 and 200),
  photo_path text,
  member_id uuid not null,
  created_by uuid not null references auth.users (id),
  approved_by uuid references auth.users (id),
  synced_by uuid references auth.users (id),
  client_created_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (shift_id, store_id) references public.shifts (id, store_id),
  foreign key (member_id, org_id) references public.org_members (id, org_id),
  unique (id, store_id)
);
create index cash_movements_shift_idx on public.cash_movements (shift_id);
create index cash_movements_store_idx on public.cash_movements (store_id, created_at desc);
create index cash_movements_org_id_idx on public.cash_movements (org_id);
create index cash_movements_member_idx on public.cash_movements (member_id, created_at desc);

-- Append-only, except the receipt photo, set once (attach_cash_movement_photo).
create function private.guard_cash_movement_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.photo_path is not null or new.photo_path is null
     or (to_jsonb(new) - 'photo_path') <> (to_jsonb(old) - 'photo_path') then
    raise exception 'Cash movements are append-only' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger guard_cash_movement_update before update on public.cash_movements
  for each row execute function private.guard_cash_movement_update();
create trigger prevent_delete before delete on public.cash_movements
  for each row execute function private.prevent_delete();
create trigger protect_identity_columns before update on public.cash_movements
  for each row execute function private.protect_identity_columns();

alter table public.cash_movements enable row level security;
alter table public.cash_movements force row level security;
revoke all on public.cash_movements from anon;
revoke insert, update, delete, truncate, trigger, references on public.cash_movements from authenticated;
create policy cash_movements_select on public.cash_movements for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}'))
         or (created_by = (select auth.uid()) and store_id in (select private.user_store_ids()))
         or (select private.is_super_admin()));

-- Shifts: no direct writes any more (open_shift / close_shift / approve_shift_variance).
drop policy shifts_insert on public.shifts;
drop policy shifts_update on public.shifts;
revoke insert, update, delete, truncate, trigger, references on public.shifts from authenticated;

-- ===========================================================================
-- Drawer math
-- ===========================================================================
-- EGP notes and coins, in piasters.
create function private.cash_denominations()
returns bigint[]
language sql
immutable
set search_path = ''
as $$
  select array[20000, 10000, 5000, 2000, 1000, 500, 100, 50, 25]::bigint[];
$$;

-- {"<piasters>": count} → counted total, or null when the breakdown is malformed.
create function private.counted_cash(p_breakdown jsonb)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text;
  v_value jsonb;
  v_total bigint := 0;
begin
  if jsonb_typeof(p_breakdown) is distinct from 'object' then
    return null;
  end if;
  for v_key, v_value in select key, value from jsonb_each(p_breakdown) loop
    if v_key !~ '^[0-9]{1,6}$' or not (v_key::bigint = any (private.cash_denominations()))
       or jsonb_typeof(v_value) <> 'number' or v_value::numeric <> trunc(v_value::numeric)
       or v_value::numeric not between 0 and 100000 then
      return null;
    end if;
    v_total := v_total + v_key::bigint * v_value::bigint;
  end loop;
  return v_total;
end;
$$;

-- What the breakdown signature covers: "<piasters>:<count>" by denomination, largest first.
-- src/features/pos/offline/keys.ts builds the same string.
create function private.breakdown_digest(p_breakdown jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(string_agg(key || ':' || (value #>> '{}'), ';' order by key::bigint desc), '')
  from jsonb_each(coalesce(p_breakdown, '{}'));
$$;

-- Everything a shift's drawer and reports need, from the ledgers. Exchange credit never touches
-- the drawer (only method = 'cash' counts).
create function private.shift_totals(p_shift_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with s as (select * from public.shifts where id = p_shift_id),
  pay as (
    select p.kind, p.method::text as method, sum(p.amount) as amount, count(*) as n
    from public.payments p where p.shift_id = p_shift_id and p.status = 'completed'
    group by 1, 2
  ),
  mv as (
    select coalesce(sum(m.amount) filter (where m.kind = 'pay_in'), 0) as pay_ins,
           coalesce(sum(m.amount) filter (where m.kind = 'pay_out'), 0) as pay_outs,
           coalesce(sum(m.amount) filter (where m.kind = 'expense'), 0) as expenses,
           count(*) as n
    from public.cash_movements m where m.shift_id = p_shift_id
  ),
  ord as (
    select count(*) as n, coalesce(sum(o.total), 0) as total, coalesce(sum(o.discount_total), 0) as discounts
    from public.orders o where o.shift_id = p_shift_id and o.status = 'completed'
  ),
  ret as (
    select count(*) as n, coalesce(sum(r.total), 0) as total
    from public.returns r where r.shift_id = p_shift_id and r.status = 'completed'
  ),
  t as (
    select
      (select opening_cash from s) as opening,
      coalesce((select amount from pay where kind = 'sale' and method = 'cash'), 0) as cash_sales,
      coalesce((select amount from pay where kind = 'refund' and method = 'cash'), 0) as cash_refunds,
      mv.pay_ins, mv.pay_outs, mv.expenses, mv.n as movements
    from mv
  )
  select jsonb_build_object(
    'opening_cash', t.opening,
    'cash_sales', t.cash_sales,
    'cash_refunds', t.cash_refunds,
    'pay_ins', t.pay_ins,
    'pay_outs', t.pay_outs,
    'expenses', t.expenses,
    'expected_cash', t.opening + t.cash_sales - t.cash_refunds + t.pay_ins - t.pay_outs - t.expenses,
    'sales_by_method', coalesce((select jsonb_object_agg(method, amount) from pay where kind = 'sale'), '{}'),
    'refunds_by_method', coalesce((select jsonb_object_agg(method, amount) from pay where kind = 'refund'), '{}'),
    'sales_count', ord.n, 'sales_total', ord.total, 'discount_total', ord.discounts,
    'returns_count', ret.n, 'returns_total', ret.total,
    'movements_count', t.movements)
  from t, ord, ret;
$$;

-- ===========================================================================
-- Open: the acting member (signed when it isn't the signed-in user) owns the drawer.
-- Signature: "open_shift|<shift_id>|<register_id>|<member_id>|<opening_cash>".
-- ===========================================================================
drop function public.open_shift(uuid, bigint, uuid, uuid);
create function public.open_shift(p_register_id uuid, p_opening_cash bigint, p_client_uuid uuid default null,
                                  p_shift_id uuid default null, p_actor jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_register public.registers%rowtype;
  v_shift public.shifts%rowtype;
  v_actor jsonb;
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  select r.* into v_register from public.registers r
  join public.stores s on s.id = r.store_id
  where r.id = p_register_id and r.is_active and s.is_active
    and r.store_id in (select private.user_store_ids())
  for update of r;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;

  if p_opening_cash is null or p_opening_cash < 0 or p_opening_cash > 100000000000 then
    raise exception 'Invalid opening cash' using errcode = '22023', hint = 'invalid_amount';
  end if;

  if p_client_uuid is not null then
    select * into v_shift from public.shifts where client_uuid = p_client_uuid;
    if found then
      if v_shift.register_id <> p_register_id then
        raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
      end if;
      return v_shift.id;
    end if;
  end if;
  if p_shift_id is not null then
    select * into v_shift from public.shifts where id = p_shift_id;
    if found then
      if v_shift.register_id <> p_register_id then
        raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
      end if;
      return v_shift.id;
    end if;
  end if;

  v_actor := private.resolve_actor(v_register.org_id, v_register.store_id, v_register.id, coalesce(p_actor, '{}'),
    format('open_shift|%s|%s|%s|%s', p_shift_id, v_register.id, p_actor ->> 'acting_member_id', p_opening_cash), now());

  select id into v_id from public.shifts where register_id = p_register_id and status = 'open';
  if found then
    return v_id;
  end if;

  insert into public.shifts (id, org_id, store_id, register_id, client_uuid, opened_by, opening_cash, cashier_member_id)
  values (coalesce(p_shift_id, gen_random_uuid()), v_register.org_id, v_register.store_id, v_register.id,
          p_client_uuid, (v_actor ->> 'user_id')::uuid, p_opening_cash, (v_actor ->> 'member_id')::uuid)
  returning id into v_id;
  return v_id;
end;
$$;

-- ===========================================================================
-- Close (blind count). p = {shift_id, close_client_uuid, counted_breakdown, terminal_totals?,
--   acting_member_id + acting_key_id + member_proof, approval? | approval_id?, device_id?,
--   client_closed_at?, offline?, z_seq? (the device's Z-report number)}
-- Signature: "close_shift|<close_client_uuid>|<register_id>|<member_id>|<counted>|<breakdown_digest>" (the
-- shift is left out, as for sales: the till re-points queued rows at the server's shift).
-- A close never fails because of the count: above the threshold without a valid approval the
-- shift closes as 'pending' and managers approve it later (approve_shift_variance).
-- ===========================================================================
create function public.close_shift(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_shift public.shifts%rowtype;
  v_org public.organizations%rowtype;
  v_close_uuid uuid;
  v_counted bigint;
  v_totals jsonb;
  v_expected bigint;
  v_variance bigint;
  v_status text := 'ok';
  v_last_z bigint;
  v_z bigint;
  v_z_number text;
  v_actor jsonb;
  v_at timestamptz;
  v_approval public.discount_approvals%rowtype;
  v_approved_by uuid;
  v_flags jsonb := '[]';
  v_flag jsonb;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  begin
    v_close_uuid := (p ->> 'close_client_uuid')::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end;
  v_counted := private.counted_cash(p -> 'counted_breakdown');
  if v_close_uuid is null or v_counted is null
     or (p ? 'terminal_totals' and jsonb_typeof(p -> 'terminal_totals') not in ('object', 'null')) then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;

  select * into v_shift from public.shifts s
  where s.id = (p ->> 'shift_id')::uuid and s.store_id in (select private.user_store_ids())
  for update;
  if not found then
    raise exception 'Shift not found' using errcode = '42501', hint = 'not_allowed';
  end if;
  if nullif(p ->> 'device_id', '') is not null
     and not exists (select 1 from public.register_devices d
                     where d.register_id = v_shift.register_id and d.device_id::text = p ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;
  if v_shift.close_client_uuid = v_close_uuid then
    return jsonb_build_object('shift_id', v_shift.id, 'replayed', true, 'counted_cash', v_shift.counted_cash,
                              'expected_cash', v_shift.expected_cash, 'variance', v_shift.cash_difference,
                              'variance_status', v_shift.variance_status, 'summary', v_shift.close_summary,
                              'z_number', v_shift.z_number);
  end if;
  if v_shift.status <> 'open' then
    raise exception 'Shift already closed' using errcode = 'P0001', hint = 'already_closed';
  end if;
  if exists (select 1 from public.shifts s where s.close_client_uuid = v_close_uuid) then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;

  select * into v_org from public.organizations o where o.id = v_shift.org_id;
  v_at := private.clamp_device_time(p ->> 'client_closed_at');
  v_actor := private.resolve_actor(v_shift.org_id, v_shift.store_id, v_shift.register_id, p,
    format('close_shift|%s|%s|%s|%s|%s', v_close_uuid, v_shift.register_id, p ->> 'acting_member_id', v_counted,
           private.breakdown_digest(p -> 'counted_breakdown')), v_at);
  select coalesce(jsonb_agg(jsonb_build_object('kind', f, 'detail', jsonb_build_object('member_id', v_actor ->> 'member_id'))), '[]')
    into v_flags from jsonb_array_elements_text(v_actor -> 'flags') f;

  if nullif(p ->> 'register_id', '') is not null and p ->> 'register_id' <> v_shift.register_id::text then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  -- The drawer owner counts; an owner/manager may close for them. Another cashier may only count
  -- it on that register's own till (a handover after the owner left), recorded and flagged; never
  -- from elsewhere, so nobody can close a colleague's drawer remotely.
  if v_shift.cashier_member_id is not null
     and (v_actor ->> 'member_id')::uuid is distinct from v_shift.cashier_member_id
     and (v_actor ->> 'role') not in ('owner', 'manager') then
    if nullif(p ->> 'device_id', '') is null then
      raise exception 'Another cashier''s drawer' using errcode = '42501', hint = 'drawer_handover';
    end if;
    v_flags := v_flags || jsonb_build_object('kind', 'closed_by_other', 'detail',
      jsonb_build_object('shift_id', v_shift.id, 'drawer_owner', v_shift.cashier_member_id, 'closed_by', v_actor ->> 'member_id'));
  end if;

  v_totals := private.shift_totals(v_shift.id);
  v_expected := (v_totals ->> 'expected_cash')::bigint;
  v_variance := v_counted - v_expected;

  if abs(v_variance) > v_org.shift_variance_threshold then
    v_status := 'pending';
    -- An approval covers a variance up to its amount (the till knew the count it approved).
    if nullif(p ->> 'approval_id', '') is not null then
      select * into v_approval from public.discount_approvals a
      where a.id = (p ->> 'approval_id')::uuid and a.org_id = v_shift.org_id and a.store_id = v_shift.store_id
        and a.kind = 'variance' and a.order_client_uuid = v_close_uuid and a.used_at is null
        and a.created_at > now() - interval '24 hours' and a.approved_amount >= abs(v_variance)
        and a.requested_by in (v_user_id, (v_actor ->> 'user_id')::uuid)
      for update;
      if found and private.approver_allows(v_shift.org_id, v_approval.approved_by, null, 0, false) then
        update public.discount_approvals set used_at = now() where id = v_approval.id;
        v_approved_by := v_approval.approved_by;
      end if;
    elsif jsonb_typeof(p -> 'approval' -> 'amount') = 'number'
          and (p -> 'approval' ->> 'amount')::numeric >= abs(v_variance)
          and abs(v_variance) <= v_org.max_offline_approval_amount then
      v_approved_by := private.verify_approval(v_shift.org_id, v_shift.store_id, v_shift.register_id, p -> 'approval',
        format('approve|variance|%s|%s', v_close_uuid, p -> 'approval' ->> 'amount'), v_at);
      if v_approved_by is not null then
        insert into public.discount_approvals (
          org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at, used_at, kind)
        values (v_shift.org_id, v_shift.store_id, v_close_uuid, (v_actor ->> 'user_id')::uuid, v_approved_by,
                (p -> 'approval' ->> 'amount')::bigint, now(), now(), 'variance');
      end if;
    end if;
    if v_approved_by is not null then
      v_status := 'approved';
    else
      v_flags := v_flags || jsonb_build_object('kind', 'variance_pending', 'detail',
        jsonb_build_object('shift_id', v_shift.id, 'variance', v_variance));
    end if;
  end if;

  -- Z number: the device's (printed on its Z-report), unless the register already has it (after a
  -- forced takeover); then the next one, flagged. A close is never refused for its number.
  insert into public.register_counters (register_id, store_id, org_id)
  values (v_shift.register_id, v_shift.store_id, v_shift.org_id)
  on conflict do nothing;
  select c.last_z_seq into v_last_z from public.register_counters c where c.register_id = v_shift.register_id for update;
  if jsonb_typeof(p -> 'z_seq') = 'number' and (p ->> 'z_seq')::numeric = trunc((p ->> 'z_seq')::numeric)
     and (p ->> 'z_seq')::numeric between 1 and v_last_z + 10000
     and not exists (select 1 from public.shifts s where s.register_id = v_shift.register_id and s.z_seq = (p ->> 'z_seq')::bigint) then
    v_z := (p ->> 'z_seq')::bigint;
  else
    v_z := v_last_z + 1;
    if jsonb_typeof(p -> 'z_seq') = 'number' then
      v_flags := v_flags || jsonb_build_object('kind', 'receipt_number_conflict', 'detail',
        jsonb_build_object('printed_z_seq', p -> 'z_seq', 'stored_z_seq', v_z));
    end if;
  end if;
  update public.register_counters set last_z_seq = greatest(last_z_seq, v_z) where register_id = v_shift.register_id;
  select private.z_number(st.code, r.code, v_z) into v_z_number
  from public.registers r join public.stores st on st.id = r.store_id where r.id = v_shift.register_id;

  update public.shifts set
    z_seq = v_z, z_number = v_z_number,
    status = 'closed', closed_by = (v_actor ->> 'user_id')::uuid, closed_at = coalesce(v_at, now()),
    counted_cash = v_counted, expected_cash = v_expected, counted_breakdown = p -> 'counted_breakdown',
    close_summary = v_totals, terminal_totals = nullif(p -> 'terminal_totals', 'null'::jsonb),
    variance_status = v_status, variance_approved_by = v_approved_by,
    variance_approved_at = case when v_approved_by is not null then now() end,
    close_client_uuid = v_close_uuid, closed_offline = coalesce((p ->> 'offline')::boolean, false)
  where id = v_shift.id
  returning * into v_shift;

  for v_flag in select value from jsonb_array_elements(v_flags) loop
    insert into public.sync_flags (org_id, store_id, register_id, kind, detail)
    values (v_shift.org_id, v_shift.store_id, v_shift.register_id, v_flag ->> 'kind',
            coalesce(v_flag -> 'detail', '{}') || jsonb_build_object('shift_id', v_shift.id));
  end loop;

  return jsonb_build_object('shift_id', v_shift.id, 'replayed', false, 'counted_cash', v_counted,
                            'expected_cash', v_expected, 'variance', v_variance, 'variance_status', v_status,
                            'summary', v_totals, 'z_number', v_z_number);
end;
$$;

-- A pending variance, approved later by an owner/manager's PIN (server check, audited).
create function public.approve_shift_variance(p_shift_id uuid, p_approver_member_id uuid, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_shift public.shifts%rowtype;
  v_check jsonb;
begin
  select * into v_shift from public.shifts s
  where s.id = p_shift_id and s.store_id in (select private.user_store_ids('{owner,manager}'))
  for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_shift.variance_status is distinct from 'pending' then
    raise exception 'Nothing to approve' using errcode = 'P0001', hint = 'not_pending';
  end if;
  v_check := private.check_approver_pin(v_shift.store_id, p_approver_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;
  update public.shifts
  set variance_status = 'approved', variance_approved_by = (v_check ->> 'approver_user_id')::uuid,
      variance_approved_at = now()
  where id = v_shift.id;
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (v_shift.org_id, auth.uid(), 'shift.variance_approved', 'shifts', v_shift.id,
          jsonb_build_object('store_id', v_shift.store_id, 'variance', v_shift.cash_difference,
                             'approved_by', (v_check ->> 'approver_user_id')::uuid));
  return jsonb_build_object('ok', true);
end;
$$;

-- ===========================================================================
-- Cash movements. p = {client_uuid, store_id, register_id, shift_id, kind, amount, reason,
--   acting member + proof, approval? | approval_id?, device_id?, client_created_at?, offline?}
-- Signature: "cash|<client_uuid>|<register_id>|<member_id>|<kind>|<amount>|<reason>" (the shift is
-- left out: the till re-points queued rows at the server's shift).
-- ===========================================================================
create function public.record_cash_movement(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_client_uuid uuid;
  v_register public.registers%rowtype;
  v_shift public.shifts%rowtype;
  v_existing public.cash_movements%rowtype;
  v_device boolean;
  v_at timestamptz;
  v_actor jsonb;
  v_approval jsonb;
  v_amount bigint;
  v_reason text;
  v_id uuid;
  v_flags jsonb := '[]';
  v_flag jsonb;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p -> 'amount') is distinct from 'number'
     or (p ->> 'amount')::numeric <> trunc((p ->> 'amount')::numeric)
     or (p ->> 'amount')::numeric not between 1 and 100000000000
     or coalesce(p ->> 'kind', '') not in ('pay_in', 'pay_out', 'expense') then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_amount := (p ->> 'amount')::bigint;
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if char_length(v_reason) not between 1 and 200 then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  begin
    v_client_uuid := (p ->> 'client_uuid')::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end;
  if v_client_uuid is null then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_device := nullif(p ->> 'device_id', '') is not null;

  select r.* into v_register from public.registers r
  where r.id = (p ->> 'register_id')::uuid and r.store_id = (p ->> 'store_id')::uuid
    and r.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_device and not exists (select 1 from public.register_devices d
                              where d.register_id = v_register.id and d.device_id::text = p ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('cash_movement:' || v_client_uuid::text, 0));
  select * into v_existing from public.cash_movements m where m.client_uuid = v_client_uuid;
  if found then
    if v_existing.register_id <> v_register.id or v_existing.kind <> p ->> 'kind' or v_existing.amount <> v_amount then
      raise exception 'This key was already used' using errcode = '23505', hint = 'replay_mismatch';
    end if;
    return jsonb_build_object('id', v_existing.id, 'replayed', true);
  end if;

  v_at := private.clamp_device_time(p ->> 'client_created_at');
  v_actor := private.resolve_actor(v_register.org_id, v_register.store_id, v_register.id, p,
    format('cash|%s|%s|%s|%s|%s|%s', v_client_uuid, v_register.id, p ->> 'acting_member_id', p ->> 'kind',
           v_amount, v_reason), v_at);
  select coalesce(jsonb_agg(jsonb_build_object('kind', f, 'detail', jsonb_build_object('member_id', v_actor ->> 'member_id'))), '[]')
    into v_flags from jsonb_array_elements_text(v_actor -> 'flags') f;

  select * into v_shift from public.shifts s
  where s.id = (p ->> 'shift_id')::uuid and s.register_id = v_register.id
  for share;
  if not found or (v_shift.status <> 'open' and not v_device) then
    raise exception 'No open shift on this register' using errcode = 'P0001', hint = 'shift_not_open';
  end if;
  if v_shift.status <> 'open' then
    v_flags := v_flags || jsonb_build_object('kind', 'late_shift', 'detail', jsonb_build_object('shift_id', v_shift.id));
  end if;
  -- Cash in or out of a cashier's drawer is theirs (or an owner's/manager's); offline it is kept, flagged.
  if (v_actor ->> 'role') = 'cashier' and v_shift.cashier_member_id is not null
     and v_shift.cashier_member_id is distinct from (v_actor ->> 'member_id')::uuid then
    if not v_device then
      raise exception 'Another cashier''s drawer' using errcode = 'P0001', hint = 'drawer_handover';
    end if;
    v_flags := v_flags || jsonb_build_object('kind', 'other_cashier', 'detail',
      jsonb_build_object('shift_id', v_shift.id, 'drawer_owner', v_shift.cashier_member_id, 'member_id', v_actor ->> 'member_id'));
  end if;

  v_approval := private.require_permission(v_register.org_id, v_register.store_id, v_register.id, v_actor,
    'cash_movement', v_amount, v_client_uuid, p, v_at);
  if (v_approval ->> 'offline')::boolean then
    v_flags := v_flags || jsonb_build_object('kind', 'offline_approval', 'detail',
      jsonb_build_object('approved_by', v_approval ->> 'approved_by', 'amount', v_amount, 'cash_movement', v_client_uuid));
  end if;

  insert into public.cash_movements (org_id, store_id, register_id, shift_id, client_uuid, kind, amount, reason,
                                     member_id, created_by, approved_by, synced_by, client_created_at)
  values (v_register.org_id, v_register.store_id, v_register.id, v_shift.id, v_client_uuid, p ->> 'kind', v_amount,
          v_reason, (v_actor ->> 'member_id')::uuid, (v_actor ->> 'user_id')::uuid,
          (v_approval ->> 'approved_by')::uuid, v_user_id, v_at)
  returning id into v_id;

  for v_flag in select value from jsonb_array_elements(v_flags) loop
    insert into public.sync_flags (org_id, store_id, register_id, kind, detail)
    values (v_register.org_id, v_register.store_id, v_register.id, v_flag ->> 'kind',
            coalesce(v_flag -> 'detail', '{}') || jsonb_build_object('cash_movement_id', v_id));
  end loop;

  return jsonb_build_object('id', v_id, 'replayed', false);
end;
$$;

-- ===========================================================================
-- Receipt photos: private bucket, path {org_id}/{store_id}/cash/{movement_id}.webp. The till
-- uploads after the movement synced, then links it once.
-- ===========================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('cash-receipts', 'cash-receipts', false, 2097152, array['image/webp', 'image/jpeg'])
on conflict (id) do nothing;

create policy cash_receipts_select on storage.objects for select to authenticated
  using (
    bucket_id = 'cash-receipts'
    and exists (select 1 from private.user_store_ids('{owner,manager}') s where s::text = (storage.foldername(name))[2])
  );
-- A photo may be uploaded only for a movement the uploader recorded or synced.
create function private.can_upload_cash_photo(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.cash_movements m
    where p_name = format('%s/%s/cash/%s.webp', m.org_id, m.store_id, m.id)
      and m.photo_path is null
      and (m.created_by = auth.uid() or m.synced_by = auth.uid())
      and m.store_id in (select private.user_store_ids()));
$$;

create policy cash_receipts_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'cash-receipts' and private.can_upload_cash_photo(name));

create function public.attach_cash_movement_photo(p_id uuid, p_path text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.cash_movements%rowtype;
begin
  select * into v from public.cash_movements m
  where m.id = p_id and m.store_id in (select private.user_store_ids())
    and (m.created_by = auth.uid() or m.synced_by = auth.uid())
  for update;
  if not found or v.photo_path is not null
     or p_path is distinct from format('%s/%s/cash/%s.webp', v.org_id, v.store_id, v.id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  update public.cash_movements set photo_path = p_path where id = p_id;
end;
$$;

-- ===========================================================================
-- X / Z data for a shift: owners/managers of the branch, or a member whose role may see totals.
-- ===========================================================================
create function public.shift_report(p_shift_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_shift public.shifts%rowtype;
  v_role text;
begin
  select * into v_shift from public.shifts s
  where s.id = p_shift_id and s.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select m.role::text into v_role from public.org_members m
  where m.org_id = v_shift.org_id and m.user_id = auth.uid() and m.status = 'active';
  if private.role_permission(v_shift.org_id, v_role, 'view_shift_totals') <> 'allow' then
    raise exception 'Not permitted' using errcode = '42501', hint = 'not_permitted';
  end if;
  return jsonb_build_object(
    'shift', to_jsonb(v_shift) - 'close_summary',
    'totals', case when v_shift.status = 'closed' then v_shift.close_summary else private.shift_totals(v_shift.id) end,
    'live', private.shift_totals(v_shift.id));
end;
$$;

revoke all on function public.open_shift(uuid, bigint, uuid, uuid, jsonb) from public, anon;
grant execute on function public.open_shift(uuid, bigint, uuid, uuid, jsonb) to authenticated;
revoke all on function public.close_shift(jsonb) from public, anon;
grant execute on function public.close_shift(jsonb) to authenticated;
revoke all on function public.approve_shift_variance(uuid, uuid, text) from public, anon;
grant execute on function public.approve_shift_variance(uuid, uuid, text) to authenticated;
revoke all on function public.record_cash_movement(jsonb) from public, anon;
grant execute on function public.record_cash_movement(jsonb) to authenticated;
revoke all on function public.attach_cash_movement_photo(uuid, text) from public, anon;
grant execute on function public.attach_cash_movement_photo(uuid, text) to authenticated;
revoke all on function public.shift_report(uuid) from public, anon;
grant execute on function public.shift_report(uuid) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
