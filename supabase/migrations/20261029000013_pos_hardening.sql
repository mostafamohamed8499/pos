-- 0013 POS hardening after the Phase 3 security review:
--   * device receipt_seq is bounded (no counter overflow, no truncated receipt numbers)
--   * PIN throttling: backoff that grows with failures, plus a per-cashier hourly cap; failures are audited
--   * completed sales are immutable through the API (no UPDATE on orders / order_items / payments)
--   * pos_approvers never shows a login email; client_created_at is clamped
--   * the new tables keep only SELECT for authenticated
--   * a replayed client_uuid must carry the same goods (request_hash), else replay_mismatch
--   * the shift row is locked while a sale lands on it
--   * scale PLUs: saved by save_product, unique as numbers, lookups skip archived variants

-- ---------------------------------------------------------------------------
-- Sales are written by complete_order and changed only by future RPCs (voids, returns).
-- ---------------------------------------------------------------------------
drop policy orders_update on public.orders;
drop policy order_items_update on public.order_items;
drop policy payments_update on public.payments;

alter table public.orders add constraint orders_receipt_seq_max check (receipt_seq <= 999999999);

revoke insert, update, delete, truncate, trigger, references
  on public.register_counters, public.member_pins, public.discount_approvals from authenticated;

-- What was sold (lines, order discount, customer). A retry of the same sale sends the
-- same goods; a different cart reusing the key is refused instead of silently replayed.
alter table public.orders add column request_hash text;

create function private.order_request_hash(p_order jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select md5(jsonb_build_object(
    'lines', p_order -> 'lines',
    'order_discount', p_order -> 'order_discount',
    'customer_id', p_order -> 'customer_id'
  )::text);
$$;

-- "123" and "0123" are the same item code on a label.
create unique index product_variants_org_scale_plu_num_key
  on public.product_variants (org_id, (scale_plu::integer)) where scale_plu is not null;

-- ---------------------------------------------------------------------------
-- Receipt numbers: {STORE}-{REGISTER}-{seq}, seq padded to 6 digits and never cut.
-- ---------------------------------------------------------------------------
create function private.receipt_number(p_store_code text, p_register_code text, p_seq bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select p_store_code || '-' || p_register_code || '-'
         || case when p_seq < 1000000 then lpad(p_seq::text, 6, '0') else p_seq::text end;
$$;

-- ---------------------------------------------------------------------------
-- Approvers are shown by name, or by role when they have none (never by email).
-- ---------------------------------------------------------------------------
create or replace function public.pos_approvers(p_store_id uuid)
returns table (member_id uuid, full_name text, role public.org_role)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_store_id is null or p_store_id not in (select private.user_store_ids()) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return query
  select m.id, nullif(btrim(pr.full_name), ''), m.role
  from public.org_members m
  join public.stores s on s.org_id = m.org_id and s.id = p_store_id
  join public.member_pins mp on mp.member_id = m.id
  left join public.profiles pr on pr.id = m.user_id
  where m.status = 'active' and m.role in ('owner', 'manager')
    and private.member_can_access_store(m.id, p_store_id)
  order by m.role, 2;
end;
$$;

-- ---------------------------------------------------------------------------
-- PIN throttling. Failures never reset on lock (only a correct PIN or set_my_pin does):
-- every 5th failure locks the PIN for 15 min, doubling up to 24 h. A cashier who sent
-- 10 wrong PINs in the last hour (any approver) is refused before any PIN is checked,
-- which also caps how fast one cashier can lock managers out. Failures are audited.
-- ---------------------------------------------------------------------------
create or replace function public.request_discount_approval(
  p_store_id uuid,
  p_order_client_uuid uuid,
  p_approver_member_id uuid,
  p_pin text,
  p_amount bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  v_approver public.org_members%rowtype;
  v_pin public.member_pins%rowtype;
  v_failures integer;
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_store_id is null or p_store_id not in (select private.user_store_ids()) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select s.org_id into v_org_id from public.stores s where s.id = p_store_id and s.is_active;
  if v_org_id is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if p_order_client_uuid is null or p_amount is null or p_amount <= 0 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  -- Per-requester cap, serialized per user so parallel calls can't slip past it.
  perform pg_advisory_xact_lock(hashtextextended('pin_attempts:' || v_user_id::text, 0));
  if (select count(*) from public.audit_log a
      where a.actor_id = v_user_id and a.action = 'pin.failed' and a.created_at > now() - interval '1 hour') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;

  select * into v_approver from public.org_members m
  where m.id = p_approver_member_id and m.org_id = v_org_id and m.status = 'active'
    and m.role in ('owner', 'manager');
  if not found or not private.member_can_access_store(v_approver.id, p_store_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_approver');
  end if;

  select * into v_pin from public.member_pins where member_id = v_approver.id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_pin');
  end if;
  if v_pin.locked_until is not null and v_pin.locked_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;

  if p_pin is null or p_pin !~ '^[0-9]{4,6}$'
     or extensions.crypt(p_pin, v_pin.pin_hash) <> v_pin.pin_hash then
    v_failures := v_pin.failed_attempts + 1;
    update public.member_pins
    set failed_attempts = v_failures,
        locked_until = case
          when v_failures % 5 = 0
            then now() + least(interval '15 minutes' * power(2, v_failures / 5 - 1), interval '24 hours')
          else locked_until
        end
    where member_id = v_approver.id;
    insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
    values (v_org_id, v_user_id, 'pin.failed', 'member_pins', v_approver.id,
            jsonb_build_object('store_id', p_store_id, 'failed_attempts', v_failures));
    return jsonb_build_object('ok', false, 'reason', case when v_failures % 5 = 0 then 'locked' else 'wrong_pin' end);
  end if;

  update public.member_pins set failed_attempts = 0, locked_until = null where member_id = v_approver.id;

  insert into public.discount_approvals (
    org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at)
  values (v_org_id, p_store_id, p_order_client_uuid, v_user_id, v_approver.user_id, p_amount,
          now() + interval '10 minutes')
  returning id into v_id;

  return jsonb_build_object('ok', true, 'approval_id', v_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- complete_order: bounded device receipt_seq, untruncated receipt numbers, clamped device time.
-- (Unchanged otherwise from 0012.)
-- ---------------------------------------------------------------------------
create or replace function public.complete_order(p_order jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_client_uuid uuid;
  v_store public.stores%rowtype;
  v_register public.registers%rowtype;
  v_org public.organizations%rowtype;
  v_existing public.orders%rowtype;
  v_order public.orders%rowtype;
  v_shift_id uuid;
  v_customer_id uuid;
  v_note text;
  v_client_created_at timestamptz;
  v_line jsonb;
  v_idx integer;
  v_variant record;
  v_qty bigint;
  v_unit_price bigint;
  v_gross bigint;
  v_source text;
  v_scale_code text;
  v_plu integer;
  v_value bigint;
  v_lines jsonb := '[]';
  v_pricing_in jsonb := '[]';
  v_pricing jsonb;
  v_total bigint;
  v_discount_total bigint;
  v_subtotal bigint;
  v_is_cashier boolean;
  v_approval public.discount_approvals%rowtype;
  v_approved_by uuid;
  v_payment jsonb;
  v_method text;
  v_amount bigint;
  v_tendered bigint;
  v_paid bigint := 0;
  v_change bigint := 0;
  v_seq bigint;
  v_last_seq bigint;
  v_order_id uuid := gen_random_uuid();
  v_priced jsonb;
  i integer;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_order is null or jsonb_typeof(p_order) is distinct from 'object'
     or jsonb_typeof(p_order -> 'lines') is distinct from 'array'
     or jsonb_typeof(coalesce(p_order -> 'payments', '[]')) is distinct from 'array'
     or jsonb_typeof(p_order -> 'expected_total') is distinct from 'number' then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if not (jsonb_array_length(p_order -> 'lines') between 1 and 200
          and jsonb_array_length(coalesce(p_order -> 'payments', '[]')) <= 10) then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;

  v_client_uuid := (p_order ->> 'client_uuid')::uuid;
  if v_client_uuid is null then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;

  -- Access: an active branch the caller works in, and an active register of that branch.
  select * into v_store from public.stores s
  where s.id = (p_order ->> 'store_id')::uuid and s.is_active
    and s.id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed to sell in this branch' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_register from public.registers r
  where r.id = (p_order ->> 'register_id')::uuid and r.store_id = v_store.id and r.is_active;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  select * into v_org from public.organizations o where o.id = v_store.org_id;

  -- Idempotency. The lock serializes concurrent retries of the same key.
  perform pg_advisory_xact_lock(hashtextextended('complete_order:' || v_client_uuid::text, 0));
  select * into v_existing from public.orders o where o.client_uuid = v_client_uuid and o.org_id = v_store.org_id;
  if found then
    if v_existing.store_id <> v_store.id or v_existing.register_id <> v_register.id then
      raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
    end if;
    if v_existing.request_hash is distinct from private.order_request_hash(p_order) then
      raise exception 'This key was already used for another sale' using errcode = '23505', hint = 'replay_mismatch',
        detail = jsonb_build_object('order_id', v_existing.id, 'receipt_number', v_existing.receipt_number)::text;
    end if;
    return private.order_result(v_existing, true);
  end if;
  if exists (select 1 from public.orders o where o.client_uuid = v_client_uuid) then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;

  -- Shift: the open shift of this register.
  select s.id into v_shift_id from public.shifts s
  where s.id = (p_order ->> 'shift_id')::uuid and s.register_id = v_register.id and s.status = 'open'
  for share;
  if v_shift_id is null then
    raise exception 'No open shift on this register' using errcode = 'P0001', hint = 'shift_not_open';
  end if;

  v_customer_id := (p_order ->> 'customer_id')::uuid;
  if v_customer_id is not null and not exists (
    select 1 from public.customers c where c.id = v_customer_id and c.org_id = v_store.org_id and c.is_active
  ) then
    raise exception 'Customer not found' using errcode = 'P0002', hint = 'customer_not_found';
  end if;

  v_note := nullif(btrim(p_order ->> 'note'), '');

  -- Device clock, kept only when plausible (reports use completed_at).
  v_client_created_at := (p_order ->> 'client_created_at')::timestamptz;
  if v_client_created_at not between now() - interval '30 days' and now() + interval '5 minutes' then
    v_client_created_at := null;
  end if;
  if v_note is not null and char_length(v_note) > 500 then
    raise exception 'Note is too long' using errcode = '22001', hint = 'note_too_long';
  end if;

  -- Lines: prices and names come from the catalog, never from the device.
  for v_line, v_idx in select value, ordinality from jsonb_array_elements(p_order -> 'lines') with ordinality loop
    if jsonb_typeof(v_line) is distinct from 'object' or jsonb_typeof(v_line -> 'quantity') is distinct from 'number'
       or jsonb_typeof(v_line -> 'unit_price') is distinct from 'number' then
      raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
    end if;

    select v.id, v.sell_by, v.price, v.price_per_kg, v.cost, v.sku, v.scale_plu, v.track_inventory,
           coalesce(nullif(btrim(concat_ws(' - ', p.name_ar, v.name_ar)), ''), p.name_ar) as name_ar,
           case when p.name_en is null then null else concat_ws(' - ', p.name_en, coalesce(v.name_en, v.name_ar)) end as name_en,
           p.tax_rate_bp
      into v_variant
    from public.product_variants v
    join public.products p on p.id = v.product_id
    where v.id = (v_line ->> 'variant_id')::uuid and v.org_id = v_store.org_id and v.is_active and p.is_active;
    if not found then
      raise exception 'Product not available' using errcode = 'P0002', hint = 'variant_unavailable';
    end if;

    v_unit_price := case v_variant.sell_by when 'unit' then v_variant.price else v_variant.price_per_kg end;
    if (v_line ->> 'unit_price')::numeric <> v_unit_price then
      raise exception 'Price changed' using errcode = 'P0001', hint = 'price_changed',
        detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
    end if;

    v_scale_code := nullif(v_line ->> 'scale_barcode', '');
    v_source := 'catalog';
    if (v_line ->> 'quantity')::numeric <> trunc((v_line ->> 'quantity')::numeric) then
      raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
    end if;
    v_qty := (v_line ->> 'quantity')::numeric;

    if v_scale_code is not null then
      -- Scale label: re-parse on the server; the label decides weight or price.
      select x.plu, x.value into v_plu, v_value from private.parse_scale_barcode(v_store.scale_barcode, v_scale_code) x;
      if v_plu is null or v_variant.sell_by <> 'weight' or v_variant.scale_plu is null
         or v_variant.scale_plu::integer <> v_plu then
        raise exception 'Scale label does not match the product' using errcode = 'P0001', hint = 'scale_label_invalid';
      end if;
      v_source := 'scale_label';
      if v_store.scale_barcode ->> 'value' = 'weight' then
        v_qty := v_value;
        v_gross := private.div_round(v_qty::numeric * v_unit_price, 1000);
      else
        if v_unit_price = 0 or v_value = 0 then
          raise exception 'Scale label does not match the product' using errcode = 'P0001', hint = 'scale_label_invalid';
        end if;
        v_gross := v_value; -- the customer pays the printed price
        v_qty := private.div_round(v_value::numeric * 1000, v_unit_price);
      end if;
      if v_qty < 1 or v_qty <> (v_line ->> 'quantity')::numeric then
        raise exception 'Scale label does not match the line' using errcode = 'P0001', hint = 'scale_label_invalid';
      end if;
    elsif v_variant.sell_by = 'unit' then
      if v_qty not between 1 and 100000 then
        raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
      end if;
      v_gross := v_qty * v_unit_price;
    else
      if v_qty not between 1 and 1000000 then
        raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
      end if;
      v_gross := private.div_round(v_qty::numeric * v_unit_price, 1000);
    end if;

    v_pricing_in := v_pricing_in || jsonb_build_object(
      'gross', v_gross, 'tax_rate_bp', v_variant.tax_rate_bp, 'discount', v_line -> 'discount');
    v_lines := v_lines || jsonb_build_object(
      'variant_id', v_variant.id, 'name_ar', v_variant.name_ar, 'name_en', v_variant.name_en,
      'sku', v_variant.sku, 'sell_by', v_variant.sell_by, 'quantity', v_qty, 'unit_price', v_unit_price,
      'unit_cost', v_variant.cost, 'tax_rate_bp', v_variant.tax_rate_bp, 'price_source', v_source,
      'scale_barcode', v_scale_code, 'track_inventory', v_variant.track_inventory, 'sort_order', v_idx);
  end loop;

  v_pricing := private.price_order(v_pricing_in, p_order -> 'order_discount', v_org.prices_include_tax);
  v_total := (v_pricing ->> 'total')::bigint;
  v_subtotal := (v_pricing ->> 'subtotal')::bigint;
  v_discount_total := (v_pricing ->> 'discount_total')::bigint;

  if (p_order ->> 'expected_total')::numeric <> v_total then
    raise exception 'Totals do not match' using errcode = 'P0001', hint = 'totals_mismatch',
      detail = jsonb_build_object('total', v_total)::text;
  end if;

  -- Cashier discounts above the org limit need a one-time manager approval for this cart.
  v_is_cashier := not private.has_role(v_store.org_id, 'owner', 'manager');
  if v_is_cashier and v_discount_total > 0
     and v_discount_total::numeric * 10000 > v_subtotal::numeric * v_org.max_cashier_discount_bp then
    select * into v_approval from public.discount_approvals a
    where a.id = (p_order ->> 'approval_id')::uuid
      and a.org_id = v_store.org_id and a.store_id = v_store.id
      and a.requested_by = v_user_id and a.order_client_uuid = v_client_uuid
      and a.used_at is null and a.expires_at > now()
      and a.approved_amount >= v_discount_total
    for update;
    if not found then
      raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
    end if;
    update public.discount_approvals set used_at = now() where id = v_approval.id;
    v_approved_by := v_approval.approved_by;
  end if;

  -- Payments: Σ amount = total. Only cash may be over-tendered (change).
  for v_payment in select value from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) loop
    v_method := v_payment ->> 'method';
    if v_method is null or v_method not in ('cash', 'card', 'instapay', 'wallet')
       or jsonb_typeof(v_payment -> 'amount') is distinct from 'number' then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    v_amount := (v_payment ->> 'amount')::numeric;
    if v_amount <= 0 or v_amount::numeric <> (v_payment ->> 'amount')::numeric then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    if v_method = 'cash' then
      v_tendered := coalesce((v_payment ->> 'tendered')::numeric, v_amount);
      if v_tendered < v_amount or v_tendered > 100000000000 then
        raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
      end if;
      v_change := v_change + (v_tendered - v_amount);
    elsif v_payment ? 'tendered' and jsonb_typeof(v_payment -> 'tendered') is distinct from 'null' then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    if char_length(coalesce(v_payment ->> 'reference', '')) > 100 then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    v_paid := v_paid + v_amount;
  end loop;
  if v_paid <> v_total then
    raise exception 'Payments do not match the total' using errcode = 'P0001', hint = 'payment_mismatch';
  end if;

  -- Receipt number: per-register sequence. Phase 4 devices may send their own seq.
  insert into public.register_counters (register_id, store_id, org_id)
  values (v_register.id, v_store.id, v_store.org_id)
  on conflict do nothing;
  select c.last_seq into v_last_seq from public.register_counters c where c.register_id = v_register.id for update;
  if p_order ? 'receipt_seq' and jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'null' then
    -- A device-assigned seq (Phase 4) may run ahead of the counter, but only by a bounded window,
    -- so one request can't push a register's counter out of range.
    if jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'number'
       or (p_order ->> 'receipt_seq')::numeric <> trunc((p_order ->> 'receipt_seq')::numeric)
       or (p_order ->> 'receipt_seq')::numeric not between 1 and v_last_seq + 10000 then
      raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
    end if;
    v_seq := (p_order ->> 'receipt_seq')::numeric;
  else
    v_seq := v_last_seq + 1;
  end if;
  if exists (select 1 from public.orders o where o.register_id = v_register.id and o.receipt_seq = v_seq)
     or exists (select 1 from public.orders o where o.store_id = v_store.id
                and o.receipt_number = private.receipt_number(v_store.code, v_register.code, v_seq)) then
    raise exception 'Receipt number already used' using errcode = '23505', hint = 'receipt_number_taken';
  end if;
  update public.register_counters set last_seq = greatest(last_seq, v_seq) where register_id = v_register.id;

  insert into public.orders (
    id, org_id, store_id, register_id, shift_id, customer_id, client_uuid, receipt_number, receipt_seq,
    status, subtotal, discount_total, order_discount_amount, tax_total, total, paid_total, change_due,
    note, created_by, client_created_at, completed_at, discount_approved_by, request_hash)
  values (
    v_order_id, v_store.org_id, v_store.id, v_register.id, v_shift_id, v_customer_id, v_client_uuid,
    private.receipt_number(v_store.code, v_register.code, v_seq), v_seq,
    'completed', v_subtotal, v_discount_total, (v_pricing ->> 'order_discount')::bigint,
    (v_pricing ->> 'tax_total')::bigint, v_total, v_total, v_change,
    v_note, v_user_id, v_client_created_at, now(), v_approved_by, private.order_request_hash(p_order))
  returning * into v_order;

  for i in 0 .. jsonb_array_length(v_lines) - 1 loop
    v_line := v_lines -> i;
    v_priced := v_pricing -> 'lines' -> i;
    insert into public.order_items (
      org_id, store_id, order_id, variant_id, name_ar, name_en, sku, sell_by, quantity, unit_price, unit_cost,
      tax_rate_bp, discount_amount, order_discount_share, tax_amount, line_total, sort_order,
      price_source, scale_barcode)
    values (
      v_store.org_id, v_store.id, v_order_id, (v_line ->> 'variant_id')::uuid, v_line ->> 'name_ar',
      v_line ->> 'name_en', v_line ->> 'sku', (v_line ->> 'sell_by')::public.sell_by,
      (v_line ->> 'quantity')::bigint, (v_line ->> 'unit_price')::bigint, (v_line ->> 'unit_cost')::bigint,
      (v_line ->> 'tax_rate_bp')::integer,
      (v_priced ->> 'line_discount')::bigint + (v_priced ->> 'order_discount_share')::bigint,
      (v_priced ->> 'order_discount_share')::bigint, (v_priced ->> 'tax')::bigint,
      (v_priced ->> 'line_total')::bigint, (v_line ->> 'sort_order')::integer,
      v_line ->> 'price_source', v_line ->> 'scale_barcode');
  end loop;

  insert into public.payments (
    org_id, store_id, shift_id, client_uuid, kind, order_id, method, amount, tendered_amount, change_amount,
    reference, created_by)
  select v_store.org_id, v_store.id, v_shift_id, (p ->> 'client_uuid')::uuid, 'sale', v_order_id,
         (p ->> 'method')::public.payment_method, (p ->> 'amount')::bigint,
         case when p ->> 'method' = 'cash' then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) end,
         case when p ->> 'method' = 'cash'
              then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) - (p ->> 'amount')::bigint end,
         nullif(btrim(p ->> 'reference'), ''), v_user_id
  from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) p;

  -- Stock: one sale movement per variant. Level rows are locked in variant order first,
  -- so concurrent sales of the same items can't deadlock. Negative stock is allowed.
  insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  select distinct v_store.id, (l ->> 'variant_id')::uuid, v_store.org_id, 0
  from jsonb_array_elements(v_lines) l
  where (l ->> 'track_inventory')::boolean
  order by 2
  on conflict do nothing;
  perform 1 from public.inventory_levels lv
  where lv.store_id = v_store.id
    and lv.variant_id in (select (l ->> 'variant_id')::uuid from jsonb_array_elements(v_lines) l
                          where (l ->> 'track_inventory')::boolean)
  order by lv.variant_id
  for update;

  insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, unit_cost, order_id, created_by)
  select v_store.org_id, v_store.id, x.variant_id, -x.qty, 'sale', x.unit_cost, v_order_id, v_user_id
  from (
    select (l ->> 'variant_id')::uuid as variant_id, sum((l ->> 'quantity')::bigint) as qty,
           max((l ->> 'unit_cost')::bigint) as unit_cost
    from jsonb_array_elements(v_lines) l
    where (l ->> 'track_inventory')::boolean
    group by 1
  ) x
  order by x.variant_id;

  return private.order_result(v_order, false);
end;
$$;

-- ---------------------------------------------------------------------------
-- save_product: also saves scale_plu (left unchanged when the key is absent, e.g. older clients).
-- ---------------------------------------------------------------------------
create or replace function public.save_product(p_product_id uuid, p_product jsonb, p_variants jsonb)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v jsonb;
  v_org_id uuid := (p_product ->> 'org_id')::uuid;
  v_sort integer := 0;
  v_found boolean;
begin
  if p_product_id is null then
    raise exception 'Product id is required' using errcode = '22023';
  end if;
  if jsonb_typeof(p_variants) <> 'array' or jsonb_array_length(p_variants) = 0 then
    raise exception 'At least one variant is required' using errcode = '22023';
  end if;

  update public.products set
    name_ar = p_product ->> 'name_ar',
    name_en = nullif(p_product ->> 'name_en', ''),
    category_id = (p_product ->> 'category_id')::uuid,
    image_path = nullif(p_product ->> 'image_path', ''),
    is_active = coalesce((p_product ->> 'is_active')::boolean, true)
  where id = p_product_id and org_id = v_org_id;
  v_found := found;

  if not v_found then
    insert into public.products (id, org_id, name_ar, name_en, category_id, image_path, is_active)
    values (
      p_product_id, v_org_id, p_product ->> 'name_ar', nullif(p_product ->> 'name_en', ''),
      (p_product ->> 'category_id')::uuid, nullif(p_product ->> 'image_path', ''),
      coalesce((p_product ->> 'is_active')::boolean, true)
    );
  end if;

  for v in select * from jsonb_array_elements(p_variants) loop
    if nullif(v ->> 'id', '') is not null then
      perform private.assert_sell_by_unchanged((v ->> 'id')::uuid, (v ->> 'sell_by')::public.sell_by);
      update public.product_variants set
        name_ar = nullif(v ->> 'name_ar', ''),
        name_en = nullif(v ->> 'name_en', ''),
        sell_by = (v ->> 'sell_by')::public.sell_by,
        price = (v ->> 'price')::bigint,
        price_per_kg = (v ->> 'price_per_kg')::bigint,
        cost = (v ->> 'cost')::bigint,
        sku = nullif(v ->> 'sku', ''),
        barcode = coalesce(nullif(v ->> 'barcode', ''), barcode),
        low_stock_threshold = (v ->> 'low_stock_threshold')::bigint,
        scale_plu = case when v ? 'scale_plu' then nullif(v ->> 'scale_plu', '') else scale_plu end,
        is_active = coalesce((v ->> 'is_active')::boolean, true),
        sort_order = v_sort
      where id = (v ->> 'id')::uuid and product_id = p_product_id;
      if not found then
        raise exception 'Variant % not found on this product', v ->> 'id' using errcode = 'P0002';
      end if;
    else
      insert into public.product_variants (
        org_id, product_id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode,
        low_stock_threshold, scale_plu, is_active, sort_order
      ) values (
        v_org_id, p_product_id, nullif(v ->> 'name_ar', ''), nullif(v ->> 'name_en', ''),
        (v ->> 'sell_by')::public.sell_by, (v ->> 'price')::bigint, (v ->> 'price_per_kg')::bigint,
        (v ->> 'cost')::bigint, nullif(v ->> 'sku', ''), nullif(v ->> 'barcode', ''),
        (v ->> 'low_stock_threshold')::bigint, nullif(v ->> 'scale_plu', ''),
        coalesce((v ->> 'is_active')::boolean, true), v_sort
      );
    end if;
    v_sort := v_sort + 1;
  end loop;

  return p_product_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- pos_find_code: scale labels only match active variants.
-- ---------------------------------------------------------------------------
create or replace function public.pos_find_code(p_store_id uuid, p_code text)
returns table (
  variant_id uuid,
  product_id uuid,
  name_ar text,
  name_en text,
  variant_name_ar text,
  variant_name_en text,
  sell_by public.sell_by,
  price bigint,
  price_per_kg bigint,
  tax_rate_bp integer,
  sku text,
  barcode text,
  image_path text,
  category_id uuid,
  track_inventory boolean,
  on_hand bigint,
  low_stock_threshold bigint,
  scale_grams bigint,
  scale_price bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_store public.stores%rowtype;
  v_code text := btrim(p_code);
  v_variant_id uuid;
  v_plu integer;
  v_value bigint;
  v_grams bigint;
  v_price bigint;
begin
  select * into v_store from public.stores s where s.id = p_store_id;
  if not found or v_code is null or v_code = '' then
    return;
  end if;

  select v.id into v_variant_id from public.product_variants v
  where v.org_id = v_store.org_id and v.barcode = v_code;
  if v_variant_id is null then
    select v.id into v_variant_id from public.product_variants v
    where v.org_id = v_store.org_id and v.sku = v_code;
  end if;

  if v_variant_id is null then
    select x.plu, x.value into v_plu, v_value from private.parse_scale_barcode(v_store.scale_barcode, v_code) x;
    if v_plu is null then
      return;
    end if;
    select v.id into v_variant_id from public.product_variants v
    where v.org_id = v_store.org_id and v.sell_by = 'weight' and v.is_active and v.scale_plu::integer = v_plu;
    if v_variant_id is null then
      return;
    end if;
    if v_store.scale_barcode ->> 'value' = 'weight' then
      v_grams := v_value;
    else
      v_price := v_value;
    end if;
  end if;

  return query
  select v.id, p.id, p.name_ar, p.name_en, v.name_ar, v.name_en, v.sell_by, v.price, v.price_per_kg,
         p.tax_rate_bp, v.sku, v.barcode, p.image_path, p.category_id, v.track_inventory,
         coalesce(l.on_hand, 0), v.low_stock_threshold, v_grams, v_price
  from public.product_variants v
  join public.products p on p.id = v.product_id
  left join public.inventory_levels l on l.variant_id = v.id and l.store_id = p_store_id
  where v.id = v_variant_id and v.is_active and p.is_active;
end;
$$;

revoke all on function public.complete_order(jsonb) from public, anon;
grant execute on function public.complete_order(jsonb) to authenticated;
revoke all on function public.pos_approvers(uuid) from public, anon;
grant execute on function public.pos_approvers(uuid) to authenticated;
revoke all on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) from public, anon;
grant execute on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
