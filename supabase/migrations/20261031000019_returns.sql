-- 0019 Phase 5: returns.
--   * complete_return: by receipt (partial, by line or weight, never more than sold minus already
--     returned, checked under a lock on the order) or without a receipt; refund to the original
--     tenders or cash; restock or damaged (ledger movements either way)
--   * no-receipt / late returns and refunds are checked against the permission matrix
--   * device receipt numbers {STORE}-{REGISTER}-R{seq}, idempotent on client_uuid (+ request hash)
--   * find_order_for_return: online lookup of a receipt from another register or branch
--
-- Refund per line (src/lib/refund.ts is identical; both tests share the vectors), for a line sold
-- q_s with line_total T (after discounts, tax included) of which q_r / a_r are already returned:
--   q ≤ q_s − q_r                                          else over_return
--   amount = q = q_s − q_r ? T − a_r : least(round_half_up(T × q / q_s), T − a_r)

-- ===========================================================================
-- Schema
-- ===========================================================================
alter table public.returns
  alter column order_id drop not null,
  add column order_client_uuid uuid,
  add column receipt_number text,
  add column receipt_seq bigint check (receipt_seq between 1 and 999999999),
  add column receipt_dup smallint not null default 0 check (receipt_dup >= 0),
  add column kind text not null default 'return' check (kind in ('return', 'exchange')),
  add column exchange_order_id uuid,
  add column refund_mode text not null default 'original' check (refund_mode in ('original', 'cash')),
  add column no_receipt boolean not null default false,
  add column late boolean not null default false,
  add column member_id uuid,
  add column request_hash text,
  add column client_created_at timestamptz,
  add column synced_by uuid references auth.users (id),
  add column sold_offline boolean not null default false,
  add foreign key (exchange_order_id, org_id) references public.orders (id, org_id),
  add foreign key (member_id, org_id) references public.org_members (id, org_id),
  add constraint returns_register_receipt_seq_key unique (register_id, receipt_seq, receipt_dup),
  add constraint returns_store_receipt_number_key unique (store_id, receipt_number),
  add check (no_receipt = (order_id is null));
create index returns_member_idx on public.returns (member_id, created_at desc);
create index returns_exchange_order_idx on public.returns (exchange_order_id);

alter table public.return_items
  alter column order_item_id drop not null,
  add column disposition text not null default 'restock' check (disposition in ('restock', 'damaged')),
  add column tax_amount bigint not null default 0 check (tax_amount >= 0),
  add column unit_price bigint check (unit_price >= 0),
  add column sell_by public.sell_by,
  add column sync_xid xid8 not null default pg_current_xact_id(),
  add check (order_item_id is not null or (unit_price is not null and sell_by is not null));
update public.return_items set disposition = case when restock then 'restock' else 'damaged' end;
alter table public.return_items drop column restock;
create trigger touch_sync_xid before insert or update on public.return_items
  for each row execute function private.touch_sync_xid();
create index return_items_sync_idx on public.return_items (store_id, sync_xid, id);

alter table public.register_counters
  add column last_return_seq bigint not null default 0 check (last_return_seq >= 0);

-- Exchange credit: refund applied to the new sale of an exchange. Never cash, never the drawer.
alter type public.payment_method add value if not exists 'exchange';

-- Returns are written only by complete_return / complete_exchange.
drop policy returns_insert on public.returns;
drop policy returns_update on public.returns;
drop policy return_items_insert on public.return_items;
drop policy return_items_update on public.return_items;
revoke insert, update, delete, truncate, trigger, references on public.returns, public.return_items from authenticated;

-- ===========================================================================
-- Helpers
-- ===========================================================================
create function private.return_receipt_number(p_store_code text, p_register_code text, p_seq bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select p_store_code || '-' || p_register_code || '-R'
         || case when p_seq < 1000000 then lpad(p_seq::text, 6, '0') else p_seq::text end;
$$;

-- The refund for returning p_qty of a line (see the header).
create function private.refund_line(p_line_total bigint, p_sold bigint, p_returned_qty bigint, p_returned_amount bigint,
                                    p_qty bigint)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case when p_qty = p_sold - p_returned_qty then p_line_total - p_returned_amount
              else least(private.div_round(p_line_total::numeric * p_qty, p_sold), p_line_total - p_returned_amount) end;
$$;

-- What a return signature covers besides its key, register, member and total (keys.ts builds the
-- same string): the sale it returns, the lines, the refund mode and tenders, the device time.
create function private.return_digest(p jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select concat_ws('|',
    coalesce(p ->> 'order_client_uuid', ''),
    coalesce((select string_agg(concat_ws(':', coalesce(l ->> 'order_item_id', l ->> 'line', l ->> 'variant_id'), l ->> 'quantity',
                                          coalesce(l ->> 'disposition', 'restock'), coalesce(l ->> 'unit_price', '')),
                                ';' order by i)
              from jsonb_array_elements(p -> 'lines') with ordinality as x(l, i)), ''),
    coalesce(p ->> 'refund_mode', 'original'),
    coalesce((select string_agg(concat_ws(':', r ->> 'method', r ->> 'amount'), ';' order by i)
              from jsonb_array_elements(coalesce(p -> 'refunds', '[]')) with ordinality as y(r, i)), ''),
    coalesce(p ->> 'client_created_at', ''));
$$;

create function private.return_request_hash(p jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select md5(jsonb_build_object('order', p -> 'order_client_uuid', 'lines', p -> 'lines',
                                'refund_mode', p -> 'refund_mode', 'refunds', p -> 'refunds')::text);
$$;

-- What is still refundable per tender on an order: paid in it minus refunded in it. Exchange
-- credit is its own bucket ('exchange'): it never goes back as "original" cash (a card sale
-- exchanged and returned again would otherwise come out of the drawer); only a cash-mode refund,
-- which an approval names as such, can pay it out.
create function private.order_refundable(p_order_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with x as (
    select p.method::text as method,
           sum(case when p.kind = 'sale' then p.amount else -p.amount end) as amount
    from public.payments p
    where p.status = 'completed'
      and (p.order_id = p_order_id
           or p.return_id in (select r.id from public.returns r where r.order_id = p_order_id))
    group by 1
  )
  select coalesce(jsonb_object_agg(method, greatest(amount, 0)), '{}') from x;
$$;

-- What was returned so far on each line of an order.
create function private.order_returned(p_order_id uuid)
returns table (order_item_id uuid, quantity bigint, amount bigint, tax_amount bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select ri.order_item_id, sum(ri.quantity)::bigint, sum(ri.amount)::bigint, sum(ri.tax_amount)::bigint
  from public.return_items ri
  join public.returns r on r.id = ri.return_id
  where r.order_id = p_order_id and r.status = 'completed'
  group by ri.order_item_id;
$$;

-- ===========================================================================
-- The return itself (complete_return, and complete_exchange in 0020).
-- p = {client_uuid, store_id, register_id, shift_id, order_client_uuid?, reason?,
--   lines[{order_item_id | line, quantity, disposition}] (by receipt; line = its number in the sale) or
--   lines[{variant_id, quantity, unit_price, tax_rate_bp, disposition}] (no receipt),
--   refund_mode 'original' | 'cash', refunds[{method, amount}], expected_total,
--   acting member + proof, approvals {refund?, return_no_receipt?} (each {approval_id} or a signed
--   {approver_member_id, key_id, amount, proof}), device_id?, receipt_seq?, client_created_at?, offline?}
-- p_credit: exchange credit that must be one of the refunds (method 'exchange'), 0 for a plain return.
-- Signature: "return|<client_uuid>|<register_id>|<member_id>|<expected_total>|<return_digest>".
-- ===========================================================================
create function private.apply_return(p jsonb, p_credit bigint, p_exchange_order_id uuid)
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
  v_existing public.returns%rowtype;
  v_order public.orders%rowtype;
  v_has_order boolean := false;
  v_shift public.shifts%rowtype;
  v_device boolean;
  v_at timestamptz;
  v_price_at timestamptz;
  v_actor jsonb;
  v_flags jsonb := '[]';
  v_flag jsonb;
  v_line jsonb;
  v_item public.order_items%rowtype;
  v_variant record;
  v_done record;
  v_qty bigint;
  v_unit_price bigint;
  v_tax_rate integer;
  v_gross bigint;
  v_priced jsonb;
  v_amount bigint;
  v_tax bigint;
  v_disp text;
  v_lines jsonb := '[]';
  v_seen uuid[] := '{}';
  v_total bigint := 0;
  v_tax_total bigint := 0;
  v_late boolean := false;
  v_mode text;
  v_refundable jsonb := '{}';
  v_refund jsonb;
  v_method text;
  v_paid bigint := 0;
  v_credit_seen bigint := 0;
  v_by_method jsonb := '{}';
  v_appr_refund jsonb;
  v_appr_nr jsonb;
  v_seq bigint;
  v_last_seq bigint;
  v_dup smallint := 0;
  v_receipt text;
  v_return_id uuid := gen_random_uuid();
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p -> 'lines') is distinct from 'array'
     or jsonb_typeof(coalesce(p -> 'refunds', '[]')) is distinct from 'array'
     or jsonb_typeof(p -> 'expected_total') is distinct from 'number'
     or not (jsonb_array_length(p -> 'lines') between 1 and 200)
     or jsonb_array_length(coalesce(p -> 'refunds', '[]')) > 10
     or (p ? 'approvals' and jsonb_typeof(p -> 'approvals') not in ('object', 'null')) then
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

  select * into v_store from public.stores s
  where s.id = (p ->> 'store_id')::uuid and s.is_active and s.id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed in this branch' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_register from public.registers r
  where r.id = (p ->> 'register_id')::uuid and r.store_id = v_store.id and r.is_active;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  select * into v_org from public.organizations o where o.id = v_store.org_id;
  if v_device and not exists (select 1 from public.register_devices d
                              where d.register_id = v_register.id and d.device_id::text = p ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;

  -- Idempotency (same rules as complete_order).
  perform pg_advisory_xact_lock(hashtextextended('complete_return:' || v_client_uuid::text, 0));
  select * into v_existing from public.returns r where r.client_uuid = v_client_uuid and r.org_id = v_store.org_id;
  if found then
    if v_existing.store_id <> v_store.id or v_existing.register_id is distinct from v_register.id
       or v_existing.request_hash is distinct from private.return_request_hash(p) then
      raise exception 'This key was already used for another return' using errcode = '23505', hint = 'replay_mismatch',
        detail = jsonb_build_object('return_id', v_existing.id, 'receipt_number', v_existing.receipt_number)::text;
    end if;
    return jsonb_build_object('return_id', v_existing.id, 'receipt_number', v_existing.receipt_number,
                              'total', v_existing.total, 'replayed', true);
  end if;
  if exists (select 1 from public.returns r where r.client_uuid = v_client_uuid) then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;
  if exists (select 1 from public.sync_failures f where f.client_uuid = v_client_uuid and f.store_id = v_store.id
             and f.resolution = 'dismissed') then
    return jsonb_build_object('return_id', null, 'receipt_number', null, 'replayed', false, 'dismissed', true);
  end if;

  v_at := private.clamp_device_time(p ->> 'client_created_at');
  v_price_at := greatest(v_at, now() - interval '7 days',
    (select max(d.claimed_at) from public.register_devices d
     where d.register_id = v_register.id and d.device_id::text = p ->> 'device_id'));
  v_actor := private.resolve_actor(v_store.org_id, v_store.id, v_register.id, p,
    format('return|%s|%s|%s|%s|%s', v_client_uuid, v_register.id, p ->> 'acting_member_id', p ->> 'expected_total',
           private.return_digest(p)), v_at);
  select coalesce(jsonb_agg(jsonb_build_object('kind', f, 'detail', jsonb_build_object('member_id', v_actor ->> 'member_id'))), '[]')
    into v_flags from jsonb_array_elements_text(v_actor -> 'flags') f;

  -- The sale being returned (any branch of the org), locked: returns of one sale run one at a time.
  if nullif(p ->> 'order_client_uuid', '') is not null then
    select * into v_order from public.orders o
    where o.client_uuid = (p ->> 'order_client_uuid')::uuid and o.org_id = v_store.org_id
    for update;
    if not found or v_order.status <> 'completed' then
      raise exception 'Sale not found' using errcode = 'P0002', hint = 'order_not_found';
    end if;
    v_has_order := true;
    -- Judged at the device's time only for a device return, and never before the sale or before
    -- the device held the register (a backdated clock can't dodge the window).
    v_late := coalesce(v_order.client_created_at, v_order.completed_at)
              < case when v_device then greatest(coalesce(v_at, now()), v_order.completed_at, v_price_at) else now() end
                - make_interval(days => v_org.return_window_days);
  end if;

  select * into v_shift from public.shifts s
  where s.id = (p ->> 'shift_id')::uuid and s.register_id = v_register.id
  for share;
  if not found or (v_shift.status <> 'open' and not v_device) then
    raise exception 'No open shift on this register' using errcode = 'P0001', hint = 'shift_not_open';
  end if;
  if v_shift.status <> 'open' then
    v_flags := v_flags || jsonb_build_object('kind', 'late_shift', 'detail', jsonb_build_object('shift_id', v_shift.id));
  end if;
  -- Refunds come out of a cashier's own drawer (or an owner's/manager's); offline: kept, flagged.
  if (v_actor ->> 'role') = 'cashier' and v_shift.cashier_member_id is not null
     and v_shift.cashier_member_id is distinct from (v_actor ->> 'member_id')::uuid then
    if not v_device then
      raise exception 'Another cashier''s drawer' using errcode = 'P0001', hint = 'drawer_handover';
    end if;
    v_flags := v_flags || jsonb_build_object('kind', 'other_cashier', 'detail',
      jsonb_build_object('shift_id', v_shift.id, 'drawer_owner', v_shift.cashier_member_id, 'member_id', v_actor ->> 'member_id'));
  end if;

  -- Lines.
  for v_line in select value from jsonb_array_elements(p -> 'lines') loop
    if jsonb_typeof(v_line) is distinct from 'object' or jsonb_typeof(v_line -> 'quantity') is distinct from 'number'
       or (v_line ->> 'quantity')::numeric <> trunc((v_line ->> 'quantity')::numeric)
       or (v_line ->> 'quantity')::numeric not between 1 and 1000000
       or coalesce(v_line ->> 'disposition', 'restock') not in ('restock', 'damaged') then
      raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
    end if;
    v_qty := (v_line ->> 'quantity')::bigint;
    v_disp := coalesce(v_line ->> 'disposition', 'restock');

    if v_has_order then
      -- By id, or by its line number in the sale (a till returning a sale it hasn't synced yet).
      begin
        if v_line ? 'line' then
          if jsonb_typeof(v_line -> 'line') <> 'number' then
            raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
          end if;
          select * into v_item from public.order_items i
          where i.order_id = v_order.id and i.sort_order = (v_line ->> 'line')::numeric;
        else
          select * into v_item from public.order_items i
          where i.id = (v_line ->> 'order_item_id')::uuid and i.order_id = v_order.id;
        end if;
      exception when invalid_text_representation or numeric_value_out_of_range then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end;
      if not found or v_item.id = any (v_seen) then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end if;
      v_seen := v_seen || v_item.id;
      select coalesce(sum(x.quantity), 0)::bigint as quantity, coalesce(sum(x.amount), 0)::bigint as amount,
             coalesce(sum(x.tax_amount), 0)::bigint as tax_amount
        into v_done
      from private.order_returned(v_order.id) x where x.order_item_id = v_item.id;
      if v_qty > v_item.quantity - v_done.quantity then
        raise exception 'More than was sold' using errcode = 'P0001', hint = 'over_return',
          detail = jsonb_build_object('order_item_id', v_item.id, 'available', v_item.quantity - v_done.quantity)::text;
      end if;
      v_amount := private.refund_line(v_item.line_total, v_item.quantity, v_done.quantity, v_done.amount, v_qty);
      v_tax := private.refund_line(v_item.tax_amount, v_item.quantity, v_done.quantity, v_done.tax_amount, v_qty);
      select v.track_inventory, v.cost into v_variant from public.product_variants v where v.id = v_item.variant_id;
      v_lines := v_lines || jsonb_build_object(
        'order_item_id', v_item.id, 'variant_id', v_item.variant_id, 'quantity', v_qty, 'amount', v_amount,
        'tax', v_tax, 'disposition', v_disp, 'unit_cost', coalesce(v_item.unit_cost, v_variant.cost),
        'track_inventory', v_variant.track_inventory);
    else
      -- No receipt: priced like a sale of the item now (or at the device's recent price).
      if jsonb_typeof(v_line -> 'unit_price') is distinct from 'number' then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end if;
      begin
        select v.id, v.sell_by, v.price, v.price_per_kg, v.cost, v.track_inventory, p2.tax_rate_bp
          into v_variant
        from public.product_variants v join public.products p2 on p2.id = v.product_id
        where v.id = (v_line ->> 'variant_id')::uuid and v.org_id = v_store.org_id;
      exception when invalid_text_representation then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end;
      if not found then
        raise exception 'Product not available' using errcode = 'P0002', hint = 'variant_unavailable';
      end if;
      v_unit_price := case v_variant.sell_by when 'unit' then v_variant.price else v_variant.price_per_kg end;
      v_tax_rate := v_variant.tax_rate_bp;
      if (v_line ->> 'unit_price')::numeric <> v_unit_price
         or ((v_line ->> 'tax_rate_bp') is not null and (v_line ->> 'tax_rate_bp')::numeric <> v_tax_rate) then
        if not v_device or (v_line ->> 'unit_price')::numeric <> trunc((v_line ->> 'unit_price')::numeric)
           or (v_line ->> 'tax_rate_bp') is null
           or not private.price_was_valid(v_variant.id, v_variant.sell_by, (v_line ->> 'unit_price')::bigint,
                                          (v_line ->> 'tax_rate_bp')::integer, v_price_at) then
          raise exception 'Unknown price' using errcode = 'P0001', hint = 'price_unknown',
            detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
        end if;
        v_unit_price := (v_line ->> 'unit_price')::bigint;
        v_tax_rate := (v_line ->> 'tax_rate_bp')::integer;
      end if;
      if v_variant.sell_by = 'unit' and v_qty > 100000 then
        raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
      end if;
      v_gross := case v_variant.sell_by when 'unit' then v_qty * v_unit_price
                 else private.div_round(v_qty::numeric * v_unit_price, 1000) end;
      v_priced := private.price_order(jsonb_build_array(jsonb_build_object('gross', v_gross, 'tax_rate_bp', v_tax_rate)),
                                      null, v_org.prices_include_tax) -> 'lines' -> 0;
      v_amount := (v_priced ->> 'line_total')::bigint;
      v_tax := (v_priced ->> 'tax')::bigint;
      v_lines := v_lines || jsonb_build_object(
        'order_item_id', null, 'variant_id', v_variant.id, 'quantity', v_qty, 'amount', v_amount, 'tax', v_tax,
        'disposition', v_disp, 'unit_cost', v_variant.cost, 'track_inventory', v_variant.track_inventory,
        'unit_price', v_unit_price, 'sell_by', v_variant.sell_by);
    end if;
    v_total := v_total + v_amount;
    v_tax_total := v_tax_total + v_tax;
  end loop;

  if (p ->> 'expected_total')::numeric <> v_total then
    raise exception 'Totals do not match' using errcode = 'P0001', hint = 'totals_mismatch',
      detail = jsonb_build_object('total', v_total)::text;
  end if;

  -- Refund tenders: Σ = total. "original": each tender at most what is still refundable in it.
  -- "cash" (and every no-receipt return): cash only. Exchange credit only inside an exchange.
  v_mode := coalesce(p ->> 'refund_mode', 'original');
  if v_mode not in ('original', 'cash') or (not v_has_order and v_mode <> 'cash') then
    raise exception 'Invalid refund' using errcode = '22023', hint = 'invalid_refund';
  end if;
  if v_has_order then
    v_refundable := private.order_refundable(v_order.id);
  end if;
  for v_refund in select value from jsonb_array_elements(coalesce(p -> 'refunds', '[]')) loop
    v_method := v_refund ->> 'method';
    if jsonb_typeof(v_refund -> 'amount') is distinct from 'number'
       or (v_refund ->> 'amount')::numeric <> trunc((v_refund ->> 'amount')::numeric)
       or (v_refund ->> 'amount')::numeric <= 0
       or v_method is null or v_method not in ('cash', 'card', 'instapay', 'wallet', 'other', 'exchange')
       or (v_method = 'exchange' and (p_credit = 0 or v_credit_seen > 0))
       or (v_mode = 'cash' and v_method not in ('cash', 'exchange'))
       or v_by_method ? v_method then
      raise exception 'Invalid refund' using errcode = '22023', hint = 'invalid_refund';
    end if;
    v_amount := (v_refund ->> 'amount')::bigint;
    if v_method = 'exchange' then
      v_credit_seen := v_amount;
    elsif v_mode = 'original' and v_amount > coalesce((v_refundable ->> v_method)::bigint, 0) then
      raise exception 'Refund is more than was paid that way' using errcode = 'P0001', hint = 'invalid_refund',
        detail = jsonb_build_object('method', v_method, 'refundable', coalesce((v_refundable ->> v_method)::bigint, 0))::text;
    end if;
    v_by_method := v_by_method || jsonb_build_object(v_method, v_amount);
    v_paid := v_paid + v_amount;
  end loop;
  if v_paid <> v_total or v_credit_seen <> p_credit then
    raise exception 'Refunds do not match the total' using errcode = 'P0001', hint = 'payment_mismatch';
  end if;

  -- Permissions: every refund, and returns without a receipt or after the window, with approvals
  -- bound to where the money goes ("cash" or "original"): an approval for a refund to the card
  -- can't be used to pay the same amount out of the drawer.
  v_appr_refund := private.require_permission(v_store.org_id, v_store.id, v_register.id, v_actor, 'refund', v_total,
    v_client_uuid, jsonb_build_object('approval_id', p -> 'approvals' -> 'refund' ->> 'approval_id',
                                      'approval', p -> 'approvals' -> 'refund'), v_at, v_mode);
  if not v_has_order or v_late then
    v_appr_nr := private.require_permission(v_store.org_id, v_store.id, v_register.id, v_actor, 'return_no_receipt',
      v_total, v_client_uuid, jsonb_build_object('approval_id', p -> 'approvals' -> 'return_no_receipt' ->> 'approval_id',
                                                 'approval', p -> 'approvals' -> 'return_no_receipt'), v_at, v_mode);
  end if;
  if coalesce((v_appr_refund ->> 'offline')::boolean, false) or coalesce((v_appr_nr ->> 'offline')::boolean, false) then
    v_flags := v_flags || jsonb_build_object('kind', 'offline_approval', 'detail',
      jsonb_build_object('approved_by', coalesce(v_appr_nr ->> 'approved_by', v_appr_refund ->> 'approved_by'),
                         'amount', v_total, 'return', v_client_uuid));
  end if;

  -- Return receipt number: the device's own sequence on the register.
  insert into public.register_counters (register_id, store_id, org_id)
  values (v_register.id, v_store.id, v_store.org_id)
  on conflict do nothing;
  select c.last_return_seq into v_last_seq from public.register_counters c where c.register_id = v_register.id for update;
  if p ? 'receipt_seq' and jsonb_typeof(p -> 'receipt_seq') is distinct from 'null' then
    if jsonb_typeof(p -> 'receipt_seq') is distinct from 'number'
       or (p ->> 'receipt_seq')::numeric <> trunc((p ->> 'receipt_seq')::numeric)
       or (p ->> 'receipt_seq')::numeric not between 1 and v_last_seq + 10000 then
      raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
    end if;
    v_seq := (p ->> 'receipt_seq')::numeric;
  elsif v_device then
    raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
  else
    v_seq := v_last_seq + 1;
  end if;
  v_receipt := private.return_receipt_number(v_store.code, v_register.code, v_seq);
  if exists (select 1 from public.returns r where r.register_id = v_register.id and r.receipt_seq = v_seq)
     or exists (select 1 from public.returns r where r.store_id = v_store.id and r.receipt_number = v_receipt) then
    if not v_device then
      raise exception 'Receipt number already used' using errcode = '23505', hint = 'receipt_number_taken';
    end if;
    loop
      v_dup := v_dup + 1;
      v_receipt := private.return_receipt_number(v_store.code, v_register.code, v_seq) || '/' || (v_dup + 1);
      exit when not exists (select 1 from public.returns r
                            where (r.register_id = v_register.id and r.receipt_seq = v_seq and r.receipt_dup = v_dup)
                               or (r.store_id = v_store.id and r.receipt_number = v_receipt));
    end loop;
    v_flags := v_flags || jsonb_build_object('kind', 'receipt_number_conflict', 'detail',
      jsonb_build_object('printed', private.return_receipt_number(v_store.code, v_register.code, v_seq), 'stored', v_receipt));
  end if;
  update public.register_counters set last_return_seq = greatest(last_return_seq, v_seq) where register_id = v_register.id;

  if char_length(coalesce(p ->> 'reason', '')) > 500 then
    raise exception 'Reason is too long' using errcode = '22001', hint = 'note_too_long';
  end if;

  insert into public.returns (
    id, org_id, store_id, register_id, shift_id, order_id, order_client_uuid, client_uuid, status, reason,
    subtotal, tax_total, total, created_by, approved_by, receipt_number, receipt_seq, receipt_dup, kind,
    exchange_order_id, refund_mode, no_receipt, late, member_id, request_hash, client_created_at, synced_by, sold_offline)
  values (
    v_return_id, v_store.org_id, v_store.id, v_register.id, v_shift.id,
    case when v_has_order then v_order.id end, case when v_has_order then v_order.client_uuid end,
    v_client_uuid, 'completed', nullif(btrim(p ->> 'reason'), ''),
    v_total - v_tax_total, v_tax_total, v_total, (v_actor ->> 'user_id')::uuid,
    coalesce((v_appr_nr ->> 'approved_by')::uuid, (v_appr_refund ->> 'approved_by')::uuid),
    v_receipt, v_seq, v_dup, case when p_credit > 0 or p_exchange_order_id is not null then 'exchange' else 'return' end,
    p_exchange_order_id, v_mode, not v_has_order, v_late, (v_actor ->> 'member_id')::uuid,
    private.return_request_hash(p), v_at, v_user_id, coalesce((p ->> 'offline')::boolean, false));

  insert into public.return_items (org_id, store_id, return_id, order_item_id, variant_id, quantity, amount, tax_amount,
                                   disposition, unit_price, sell_by)
  select v_store.org_id, v_store.id, v_return_id, (l ->> 'order_item_id')::uuid, (l ->> 'variant_id')::uuid,
         (l ->> 'quantity')::bigint, (l ->> 'amount')::bigint, (l ->> 'tax')::bigint, l ->> 'disposition',
         (l ->> 'unit_price')::bigint, (l ->> 'sell_by')::public.sell_by
  from jsonb_array_elements(v_lines) l;

  insert into public.payments (org_id, store_id, shift_id, kind, return_id, method, amount, created_by)
  select v_store.org_id, v_store.id, v_shift.id, 'refund', v_return_id, (r ->> 'method')::public.payment_method,
         (r ->> 'amount')::bigint, (v_actor ->> 'user_id')::uuid
  from jsonb_array_elements(coalesce(p -> 'refunds', '[]')) r;

  -- Stock: back on the shelf, or back and written off as damaged (net zero, traceable).
  insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  select distinct v_store.id, (l ->> 'variant_id')::uuid, v_store.org_id, 0
  from jsonb_array_elements(v_lines) l where (l ->> 'track_inventory')::boolean
  order by 2
  on conflict do nothing;
  perform 1 from public.inventory_levels lv
  where lv.store_id = v_store.id
    and lv.variant_id in (select (l ->> 'variant_id')::uuid from jsonb_array_elements(v_lines) l
                          where (l ->> 'track_inventory')::boolean)
  order by lv.variant_id
  for update;

  insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, unit_cost, return_id, created_by)
  select v_store.org_id, v_store.id, x.variant_id, x.qty, 'return', x.unit_cost, v_return_id, (v_actor ->> 'user_id')::uuid
  from (select (l ->> 'variant_id')::uuid as variant_id, sum((l ->> 'quantity')::bigint) as qty,
               max((l ->> 'unit_cost')::bigint) as unit_cost
        from jsonb_array_elements(v_lines) l where (l ->> 'track_inventory')::boolean group by 1) x
  order by x.variant_id;
  insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, reason_code, unit_cost,
                                          return_id, reason, created_by)
  select v_store.org_id, v_store.id, x.variant_id, -x.qty, 'waste', 'damaged', x.unit_cost, v_return_id,
         'return ' || v_receipt, (v_actor ->> 'user_id')::uuid
  from (select (l ->> 'variant_id')::uuid as variant_id, sum((l ->> 'quantity')::bigint) as qty,
               max((l ->> 'unit_cost')::bigint) as unit_cost
        from jsonb_array_elements(v_lines) l
        where (l ->> 'track_inventory')::boolean and l ->> 'disposition' = 'damaged' group by 1) x
  order by x.variant_id;

  if v_has_order then
    update public.orders set returned_total = returned_total + v_total where id = v_order.id;
  end if;

  for v_flag in select value from jsonb_array_elements(v_flags) loop
    insert into public.sync_flags (org_id, store_id, register_id, variant_id, kind, detail)
    values (v_store.org_id, v_store.id, v_register.id, (v_flag ->> 'variant_id')::uuid, v_flag ->> 'kind',
            coalesce(v_flag -> 'detail', '{}') || jsonb_build_object('return_id', v_return_id));
  end loop;
  update public.sync_failures set resolved_at = now(), resolved_by = v_user_id, resolution = 'synced'
  where client_uuid = v_client_uuid and resolved_at is null;

  return jsonb_build_object('return_id', v_return_id, 'receipt_number', v_receipt, 'total', v_total,
                            'refunds', v_by_method, 'replayed', false, 'flags', jsonb_array_length(v_flags));
end;
$$;

create function public.complete_return(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.apply_return(p, 0, null);
end;
$$;

-- ===========================================================================
-- Online lookup of a receipt (another register or branch of the org). Read-only: what was sold,
-- what is left to return per line and what is refundable per tender.
-- ===========================================================================
create function public.find_order_for_return(p_store_id uuid, p_receipt_number text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_store public.stores%rowtype;
  v_order public.orders%rowtype;
begin
  select * into v_store from public.stores s where s.id = p_store_id and s.id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_order from public.orders o
  where o.org_id = v_store.org_id and o.receipt_number = upper(btrim(p_receipt_number)) and o.status = 'completed'
  order by o.created_at desc limit 1;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'order', jsonb_build_object('id', v_order.id, 'client_uuid', v_order.client_uuid, 'receipt_number', v_order.receipt_number,
                                'store_id', v_order.store_id, 'completed_at', coalesce(v_order.client_created_at, v_order.completed_at),
                                'total', v_order.total, 'returned_total', v_order.returned_total,
                                'seller_name', (select pr.full_name from public.profiles pr where pr.id = v_order.created_by)),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', i.id, 'line', i.sort_order, 'variant_id', i.variant_id, 'name_ar', i.name_ar, 'name_en', i.name_en, 'sell_by', i.sell_by,
        'quantity', i.quantity, 'unit_price', i.unit_price, 'line_total', i.line_total, 'tax_amount', i.tax_amount,
        'returned_quantity', coalesce(x.quantity, 0), 'returned_amount', coalesce(x.amount, 0),
        'returned_tax', coalesce(x.tax_amount, 0)) order by i.sort_order)
      from public.order_items i left join private.order_returned(v_order.id) x on x.order_item_id = i.id
      where i.order_id = v_order.id), '[]'),
    'refundable', private.order_refundable(v_order.id));
end;
$$;

revoke all on function public.complete_return(jsonb) from public, anon;
grant execute on function public.complete_return(jsonb) to authenticated;
revoke all on function public.find_order_for_return(uuid, text) from public, anon;
grant execute on function public.find_order_for_return(uuid, text) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
