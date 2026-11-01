-- 0020 Phase 5: voids and drawer events, complete_order v4, exchanges, reports.
--   * pos_events: line removals, cancelled carts, no-sale drawer opens, reprints, price overrides
--     (append-only, signed, checked against the permission matrix by record_pos_events)
--   * complete_order v4: discount limit per role (role_permissions.max_discount_bp), price
--     override (permission), drawer owner (a cashier sells on their own drawer), exchange credit
--   * complete_exchange: return + new sale in one transaction
--   * pos_sync_pull v2: permissions, shift/return settings, the drawer owner, returned quantities
--   * sync failures for every outbox kind (report, retry as the reporter)
--   * loss-prevention summary/events and the audit log viewer (owners/managers)
--   * organizations.max_cashier_discount_bp is gone (the cashier row holds it)

-- ===========================================================================
-- Schema
-- ===========================================================================
alter table public.sync_flags drop constraint sync_flags_kind_check;
alter table public.sync_flags add constraint sync_flags_kind_check check (kind in (
  'negative_stock', 'price_differs', 'inactive_item', 'inactive_customer', 'late_shift',
  'receipt_number_conflict', 'offline_approval', 'member_inactive', 'revoked_key', 'approver_inactive',
  'variance_pending', 'closed_by_other', 'other_cashier'));

alter table public.order_items
  add column catalog_unit_price bigint check (catalog_unit_price >= 0),
  drop constraint order_items_price_source_check,
  add constraint order_items_price_source_check check (price_source in ('catalog', 'scale_label', 'override'));

alter table public.sync_failures drop constraint sync_failures_kind_check;
alter table public.sync_failures add constraint sync_failures_kind_check
  check (kind in ('sale', 'close_shift', 'cash_movement', 'return', 'exchange', 'pos_events'));

create table public.pos_events (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  shift_id uuid,
  client_uuid uuid not null unique,
  kind text not null check (kind in ('void_line', 'void_cart', 'no_sale', 'reprint', 'price_override')),
  member_id uuid not null,
  user_id uuid not null references auth.users (id),
  approved_by uuid references auth.users (id),
  order_client_uuid uuid,
  variant_id uuid,
  quantity bigint check (quantity >= 0),
  amount bigint not null default 0 check (amount >= 0),
  detail jsonb not null default '{}' check (length(detail::text) <= 2000),
  client_at timestamptz,
  synced_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (shift_id, store_id) references public.shifts (id, store_id),
  foreign key (member_id, org_id) references public.org_members (id, org_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index pos_events_store_idx on public.pos_events (store_id, created_at desc);
create index pos_events_member_idx on public.pos_events (member_id, created_at desc);
create index pos_events_org_id_idx on public.pos_events (org_id);
create index pos_events_shift_idx on public.pos_events (shift_id);

create trigger prevent_delete before delete on public.pos_events
  for each row execute function private.prevent_delete();
create trigger prevent_update before update on public.pos_events
  for each row execute function private.prevent_update();

alter table public.pos_events enable row level security;
alter table public.pos_events force row level security;
revoke all on public.pos_events from anon;
revoke insert, update, delete, truncate, trigger, references on public.pos_events from authenticated;
create policy pos_events_select on public.pos_events for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')) or (select private.is_super_admin()));

-- New orgs get the cashier default (the org column is dropped below).
create or replace function private.organizations_default_permissions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.default_role_permissions(new.id, 1000);
  return null;
end;
$$;

alter table public.organizations drop column max_cashier_discount_bp;

-- ===========================================================================
-- Drawer events. p = {store_id, register_id, shift_id?, device_id?, events: [{client_uuid, kind,
--   acting_member_id, acting_key_id, member_proof, order_client_uuid?, variant_id?, quantity?, amount?,
--   detail?, client_at?, approval? | approval_id?}]}
-- Each event is signed: "event|<client_uuid>|<register_id>|<member_id>|<kind>|<amount>".
-- A batch is all or nothing (a refused event keeps the batch in sync_failures).
-- ===========================================================================
create function public.record_pos_events(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_register public.registers%rowtype;
  v_shift_id uuid;
  v_event jsonb;
  v_client_uuid uuid;
  v_kind text;
  v_amount bigint;
  v_at timestamptz;
  v_actor jsonb;
  v_approval jsonb;
  v_count integer := 0;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p -> 'events') is distinct from 'array'
     or not (jsonb_array_length(p -> 'events') between 1 and 500) then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  select r.* into v_register from public.registers r
  where r.id = (p ->> 'register_id')::uuid and r.store_id = (p ->> 'store_id')::uuid
    and r.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if nullif(p ->> 'device_id', '') is not null
     and not exists (select 1 from public.register_devices d
                     where d.register_id = v_register.id and d.device_id::text = p ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;
  select s.id into v_shift_id from public.shifts s
  where s.id = nullif(p ->> 'shift_id', '')::uuid and s.register_id = v_register.id;

  for v_event in select value from jsonb_array_elements(p -> 'events') loop
    v_kind := v_event ->> 'kind';
    if jsonb_typeof(v_event) is distinct from 'object'
       or v_kind is null or v_kind not in ('void_line', 'void_cart', 'no_sale', 'reprint', 'price_override')
       or (v_event ? 'amount' and (jsonb_typeof(v_event -> 'amount') <> 'number'
                                   or (v_event ->> 'amount')::numeric <> trunc((v_event ->> 'amount')::numeric)
                                   or (v_event ->> 'amount')::numeric not between 0 and 100000000000))
       or (v_event ? 'quantity' and jsonb_typeof(v_event -> 'quantity') not in ('number', 'null'))
       or (v_event ? 'detail' and jsonb_typeof(v_event -> 'detail') not in ('object', 'null')) then
      raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
    end if;
    begin
      v_client_uuid := (v_event ->> 'client_uuid')::uuid;
    exception when invalid_text_representation then
      raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
    end;
    if v_client_uuid is null then
      raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
    end if;
    if exists (select 1 from public.pos_events e where e.client_uuid = v_client_uuid) then
      continue; -- sent before
    end if;
    v_amount := coalesce((v_event ->> 'amount')::bigint, 0);
    v_at := private.clamp_device_time(v_event ->> 'client_at');
    v_actor := private.resolve_actor(v_register.org_id, v_register.store_id, v_register.id, v_event,
      format('event|%s|%s|%s|%s|%s', v_client_uuid, v_register.id, v_event ->> 'acting_member_id', v_kind, v_amount), v_at);
    -- Overrides are checked where they take effect (complete_order); here they are only logged.
    if v_kind <> 'price_override' then
      v_approval := private.require_permission(v_register.org_id, v_register.store_id, v_register.id, v_actor,
        v_kind, v_amount, v_client_uuid, v_event, v_at);
    else
      v_approval := null;
    end if;
    insert into public.pos_events (org_id, store_id, register_id, shift_id, client_uuid, kind, member_id, user_id,
                                   approved_by, order_client_uuid, variant_id, quantity, amount, detail, client_at, synced_by)
    values (v_register.org_id, v_register.store_id, v_register.id, v_shift_id, v_client_uuid, v_kind,
            (v_actor ->> 'member_id')::uuid, (v_actor ->> 'user_id')::uuid, (v_approval ->> 'approved_by')::uuid,
            nullif(v_event ->> 'order_client_uuid', '')::uuid,
            (select v.id from public.product_variants v
             where v.id = nullif(v_event ->> 'variant_id', '')::uuid and v.org_id = v_register.org_id),
            (v_event ->> 'quantity')::bigint, v_amount, coalesce(nullif(v_event -> 'detail', 'null'::jsonb), '{}'),
            v_at, v_user_id);
    v_count := v_count + 1;
  end loop;
  return jsonb_build_object('recorded', v_count);
end;
$$;

-- ===========================================================================
-- What a sale signature covers: as in 0015, plus a line's price override when it has one
-- (concat_ws skips the null, so sales without an override sign exactly as before).
-- ===========================================================================
create or replace function private.sale_digest(p_order jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select concat_ws('|',
    coalesce((select string_agg(concat_ws(':', l ->> 'variant_id', l ->> 'quantity', l ->> 'unit_price',
                                          coalesce(l ->> 'tax_rate_bp', ''), coalesce(l -> 'discount' ->> 'kind', ''),
                                          coalesce(l -> 'discount' ->> 'value', ''), coalesce(l ->> 'scale_barcode', ''),
                                          l ->> 'price_override'),
                                ';' order by i)
              from jsonb_array_elements(p_order -> 'lines') with ordinality as x(l, i)), ''),
    coalesce(p_order -> 'order_discount' ->> 'kind', '') || ':' || coalesce(p_order -> 'order_discount' ->> 'value', ''),
    coalesce((select string_agg(concat_ws(':', p ->> 'method', p ->> 'amount', coalesce(p ->> 'tendered', '')), ';' order by i)
              from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) with ordinality as y(p, i)), ''),
    coalesce(p_order ->> 'client_created_at', ''));
$$;

-- An approver's own discount limit must cover the discount (owners: always).
create function private.approver_discount_ok(p_org_id uuid, p_approver_user_id uuid, p_discount bigint, p_subtotal bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when coalesce(m.role::text, 'manager') = 'owner' then true
    when m.role = 'cashier' then false
    else p_discount::numeric * 10000 <= p_subtotal::numeric * r.max_discount_bp end
  from (select 1) one
  left join public.org_members m on m.org_id = p_org_id and m.user_id = p_approver_user_id and m.status = 'active'
  left join public.role_permissions r on r.org_id = p_org_id and r.role = 'manager';
$$;

-- ===========================================================================
-- complete_order v4 (v3 in 0015, plus):
--   * the discount limit is the actor's role row (role_permissions.max_discount_bp); owners have
--     none, and an approver's own limit must cover the discount
--   * lines[].price_override: the unit price (or per kg) charged instead of the catalog's, with
--     the price_override permission (approvals.price_override); stored as price_source 'override'
--     with the catalog price in catalog_unit_price
--   * a cashier sells on their own drawer: online → drawer_handover, offline → flag other_cashier
--   * payments may carry one 'exchange' tender, only inside complete_exchange (pos.exchange_credit)
-- ===========================================================================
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
  v_shift public.shifts%rowtype;
  v_customer public.customers%rowtype;
  v_customer_id uuid;
  v_note text;
  v_client_created_at timestamptz;
  v_price_at timestamptz;
  v_device boolean;
  v_actor jsonb;
  v_actor_id uuid;
  v_line jsonb;
  v_idx integer;
  v_variant record;
  v_qty bigint;
  v_unit_price bigint;
  v_tax_rate integer;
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
  v_dup smallint := 0;
  v_receipt text;
  v_order_id uuid := gen_random_uuid();
  v_priced jsonb;
  v_flags jsonb := '[]';
  v_flag jsonb;
  v_max_discount_bp integer;
  v_override numeric;
  v_catalog_price bigint;
  v_overridden boolean := false;
  v_override_approval jsonb;
  v_credit bigint := coalesce(nullif(current_setting('pos.exchange_credit', true), '')::bigint, 0);
  v_credit_seen bigint := 0;
  v_override_amount bigint := 0;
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
  v_device := nullif(p_order ->> 'device_id', '') is not null;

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
  -- Device mode (record as it happened) is for a till that holds, or held, this register.
  if v_device and not exists (select 1 from public.register_devices d
                              where d.register_id = v_register.id and d.device_id::text = p_order ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;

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
  -- A manager closed this refused sale by hand: the till can stop sending it.
  if exists (select 1 from public.sync_failures f where f.client_uuid = v_client_uuid and f.store_id = v_store.id
             and f.resolution = 'dismissed') then
    return jsonb_build_object('order_id', null, 'receipt_number', null, 'replayed', false, 'dismissed', true);
  end if;

  v_client_created_at := private.clamp_device_time(p_order ->> 'client_created_at');
  -- The time old prices are judged at: the device's clock, but never before this device held the
  -- register or a week ago (a backdated sale can't reach a price from long ago).
  v_price_at := greatest(v_client_created_at, now() - interval '7 days',
    (select max(d.claimed_at) from public.register_devices d
     where d.register_id = v_register.id and d.device_id::text = p_order ->> 'device_id'));

  -- Who sold it: the signed-in user, or a member who unlocked the till with their PIN (signed).
  v_actor := private.resolve_actor(v_store.org_id, v_store.id, v_register.id, p_order,
    format('sale|%s|%s|%s|%s|%s', v_client_uuid, v_register.id, p_order ->> 'acting_member_id',
           p_order ->> 'expected_total', private.sale_digest(p_order)),
    v_client_created_at);
  v_actor_id := (v_actor ->> 'user_id')::uuid;
  select coalesce(jsonb_agg(jsonb_build_object('kind', f, 'detail', jsonb_build_object('member_id', v_actor ->> 'member_id'))), '[]')
    into v_flags from jsonb_array_elements_text(v_actor -> 'flags') f;

  -- Shift: a shift of this register. Device sales made before someone closed it are still recorded.
  select * into v_shift from public.shifts s
  where s.id = (p_order ->> 'shift_id')::uuid and s.register_id = v_register.id
  for share;
  if not found or (v_shift.status <> 'open' and not v_device) then
    raise exception 'No open shift on this register' using errcode = 'P0001', hint = 'shift_not_open';
  end if;
  if v_shift.status <> 'open' then
    v_flags := v_flags || jsonb_build_object('kind', 'late_shift', 'detail', jsonb_build_object('shift_id', v_shift.id));
  end if;
  -- One shift = one cashier's drawer. Owners/managers may ring up on it.
  if (v_actor ->> 'role') = 'cashier' and v_shift.cashier_member_id is not null
     and v_shift.cashier_member_id is distinct from (v_actor ->> 'member_id')::uuid then
    -- Only a device's sale (rung up on that till, maybe offline) is kept and flagged.
    if not v_device then
      raise exception 'Another cashier''s drawer' using errcode = 'P0001', hint = 'drawer_handover';
    end if;
    v_flags := v_flags || jsonb_build_object('kind', 'other_cashier', 'detail',
      jsonb_build_object('shift_id', v_shift.id, 'drawer_owner', v_shift.cashier_member_id,
                         'member_id', v_actor ->> 'member_id'));
  end if;

  v_customer_id := (p_order ->> 'customer_id')::uuid;
  if v_customer_id is not null then
    select * into v_customer from public.customers c where c.id = v_customer_id and c.org_id = v_store.org_id;
    if not found or (not v_customer.is_active and not v_device) then
      raise exception 'Customer not found' using errcode = 'P0002', hint = 'customer_not_found';
    end if;
    if not v_customer.is_active then
      v_flags := v_flags || jsonb_build_object('kind', 'inactive_customer', 'detail',
                                               jsonb_build_object('customer_id', v_customer_id));
    end if;
  end if;

  v_note := nullif(btrim(p_order ->> 'note'), '');
  if v_note is not null and char_length(v_note) > 500 then
    raise exception 'Note is too long' using errcode = '22001', hint = 'note_too_long';
  end if;

  -- Lines: names and costs come from the catalog. The price is the device's when the variant had
  -- it (with that tax rate) in the last 30 days; anything else is refused.
  for v_line, v_idx in select value, ordinality from jsonb_array_elements(p_order -> 'lines') with ordinality loop
    if jsonb_typeof(v_line) is distinct from 'object' or jsonb_typeof(v_line -> 'quantity') is distinct from 'number'
       or jsonb_typeof(v_line -> 'unit_price') is distinct from 'number'
       or (v_line ? 'tax_rate_bp' and jsonb_typeof(v_line -> 'tax_rate_bp') not in ('number', 'null')) then
      raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
    end if;

    select v.id, v.sell_by, v.price, v.price_per_kg, v.cost, v.sku, v.scale_plu, v.track_inventory,
           v.is_active and p.is_active as is_active,
           coalesce(nullif(btrim(concat_ws(' - ', p.name_ar, v.name_ar)), ''), p.name_ar) as name_ar,
           case when p.name_en is null then null else concat_ws(' - ', p.name_en, coalesce(v.name_en, v.name_ar)) end as name_en,
           p.tax_rate_bp
      into v_variant
    from public.product_variants v
    join public.products p on p.id = v.product_id
    where v.id = (v_line ->> 'variant_id')::uuid and v.org_id = v_store.org_id;
    if not found or (not v_variant.is_active and not v_device) then
      raise exception 'Product not available' using errcode = 'P0002', hint = 'variant_unavailable';
    end if;
    if not v_variant.is_active then
      v_flags := v_flags || jsonb_build_object('kind', 'inactive_item', 'variant_id', v_variant.id);
    end if;

    v_unit_price := case v_variant.sell_by when 'unit' then v_variant.price else v_variant.price_per_kg end;
    v_tax_rate := v_variant.tax_rate_bp;
    if (v_line ->> 'unit_price')::numeric <> v_unit_price
       or (v_line ->> 'tax_rate_bp') is not null and (v_line ->> 'tax_rate_bp')::numeric <> v_tax_rate then
      if not v_device then
        raise exception 'Price changed' using errcode = 'P0001', hint = 'price_changed',
          detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
      end if;
      if (v_line ->> 'unit_price')::numeric <> trunc((v_line ->> 'unit_price')::numeric)
         or (v_line ->> 'tax_rate_bp') is null
         or (v_line ->> 'tax_rate_bp')::numeric <> trunc((v_line ->> 'tax_rate_bp')::numeric)
         or not private.price_was_valid(v_variant.id, v_variant.sell_by, (v_line ->> 'unit_price')::bigint,
                                        (v_line ->> 'tax_rate_bp')::integer, v_price_at) then
        raise exception 'Unknown price' using errcode = 'P0001', hint = 'price_unknown',
          detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
      end if;
      v_flags := v_flags || jsonb_build_object('kind', 'price_differs', 'variant_id', v_variant.id, 'detail',
        jsonb_build_object('sold_price', (v_line ->> 'unit_price')::bigint, 'current_price', v_unit_price,
                           'sold_tax_rate_bp', (v_line ->> 'tax_rate_bp')::integer, 'current_tax_rate_bp', v_tax_rate));
      v_unit_price := (v_line ->> 'unit_price')::bigint;
      v_tax_rate := (v_line ->> 'tax_rate_bp')::integer;
    end if;

    v_scale_code := nullif(v_line ->> 'scale_barcode', '');
    v_source := 'catalog';
    v_catalog_price := v_unit_price;
    if v_line ? 'price_override' and jsonb_typeof(v_line -> 'price_override') <> 'null' then
      if jsonb_typeof(v_line -> 'price_override') <> 'number' or v_scale_code is not null then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end if;
      v_override := (v_line ->> 'price_override')::numeric;
      if v_override <> trunc(v_override) or v_override not between 0 and 100000000000 then
        raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
      end if;
      v_unit_price := v_override;
      v_source := 'override';
      v_overridden := true;
    end if;
    if (v_line ->> 'quantity')::numeric <> trunc((v_line ->> 'quantity')::numeric) then
      raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
    end if;
    v_qty := (v_line ->> 'quantity')::numeric;

    if v_scale_code is not null then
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
        v_gross := v_value;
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
    -- What the overrides take off the catalog price: the amount an override approval must cover.
    if v_source = 'override' then
      v_override_amount := v_override_amount + greatest(
        case v_variant.sell_by when 'unit' then v_qty * v_catalog_price
             else private.div_round(v_qty::numeric * v_catalog_price, 1000) end - v_gross, 0);
    end if;

    v_pricing_in := v_pricing_in || jsonb_build_object(
      'gross', v_gross, 'tax_rate_bp', v_tax_rate, 'discount', v_line -> 'discount');
    v_lines := v_lines || jsonb_build_object(
      'variant_id', v_variant.id, 'name_ar', v_variant.name_ar, 'name_en', v_variant.name_en,
      'sku', v_variant.sku, 'sell_by', v_variant.sell_by, 'quantity', v_qty, 'unit_price', v_unit_price,
      'unit_cost', v_variant.cost, 'tax_rate_bp', v_tax_rate, 'price_source', v_source,
      'scale_barcode', v_scale_code, 'track_inventory', v_variant.track_inventory, 'sort_order', v_idx,
      'catalog_unit_price', case when v_source = 'override' then v_catalog_price end);
  end loop;

  if v_overridden then
    v_override_approval := private.require_permission(v_store.org_id, v_store.id, v_register.id, v_actor,
      'price_override', v_override_amount, v_client_uuid,
      jsonb_build_object('approval_id', p_order -> 'approvals' -> 'price_override' ->> 'approval_id',
                         'approval', p_order -> 'approvals' -> 'price_override'), v_client_created_at);
    if coalesce((v_override_approval ->> 'offline')::boolean, false) then
      v_flags := v_flags || jsonb_build_object('kind', 'offline_approval', 'detail',
        jsonb_build_object('approved_by', v_override_approval ->> 'approved_by', 'price_override', true));
    end if;
  end if;

  v_pricing := private.price_order(v_pricing_in, p_order -> 'order_discount', v_org.prices_include_tax);
  v_total := (v_pricing ->> 'total')::bigint;
  v_subtotal := (v_pricing ->> 'subtotal')::bigint;
  v_discount_total := (v_pricing ->> 'discount_total')::bigint;

  if (p_order ->> 'expected_total')::numeric <> v_total then
    raise exception 'Totals do not match' using errcode = 'P0001', hint = 'totals_mismatch',
      detail = jsonb_build_object('total', v_total)::text;
  end if;

  -- Discounts above the role's limit need an owner/manager approval for this cart: one given online
  -- (approval_id, within 24 h: the sale may sync late) or signed offline on the device.
  select r.max_discount_bp into v_max_discount_bp from public.role_permissions r
  where r.org_id = v_store.org_id and r.role = (v_actor ->> 'role')::public.org_role;
  if (v_actor ->> 'role') <> 'owner' and v_discount_total > 0
     and v_discount_total::numeric * 10000 > v_subtotal::numeric * coalesce(v_max_discount_bp, 0) then
    if nullif(p_order ->> 'approval_id', '') is not null then
      select * into v_approval from public.discount_approvals a
      where a.id = (p_order ->> 'approval_id')::uuid
        and a.org_id = v_store.org_id and a.store_id = v_store.id
        and a.requested_by in (v_user_id, v_actor_id) and a.order_client_uuid = v_client_uuid
        and a.used_at is null and a.created_at > now() - interval '24 hours'
        and a.approved_amount >= v_discount_total and a.kind = 'discount'
      for update;
      if not found or not private.approver_discount_ok(v_store.org_id, v_approval.approved_by, v_discount_total, v_subtotal) then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      update public.discount_approvals set used_at = now() where id = v_approval.id;
      v_approved_by := v_approval.approved_by;
    else
      -- Signed on the till (no server PIN check): capped. Above the cap the till asks online.
      if jsonb_typeof(p_order -> 'approval' -> 'amount') is distinct from 'number'
         or (p_order -> 'approval' ->> 'amount')::numeric < v_discount_total
         or v_discount_total > v_org.max_offline_approval_amount
         or v_discount_total::numeric * 10000 > v_subtotal::numeric * v_org.max_offline_approval_bp then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      v_approved_by := private.verify_approval(v_store.org_id, v_store.id, v_register.id, p_order -> 'approval',
        format('approve|%s|%s', v_client_uuid, p_order -> 'approval' ->> 'amount'), v_client_created_at);
      if v_approved_by is null
         or not private.approver_discount_ok(v_store.org_id, v_approved_by, v_discount_total, v_subtotal) then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      insert into public.discount_approvals (
        org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at, used_at)
      values (v_store.org_id, v_store.id, v_client_uuid, v_actor_id, v_approved_by,
              (p_order -> 'approval' ->> 'amount')::bigint, now(), now());
      v_flags := v_flags || jsonb_build_object('kind', 'offline_approval', 'detail',
        jsonb_build_object('approved_by', v_approved_by, 'amount', v_discount_total));
      if not exists (select 1 from public.org_members m where m.org_id = v_store.org_id and m.user_id = v_approved_by
                     and m.status = 'active' and m.role in ('owner', 'manager')) then
        v_flags := v_flags || jsonb_build_object('kind', 'approver_inactive', 'detail', jsonb_build_object('approved_by', v_approved_by));
      end if;
    end if;
  end if;

  -- Payments: Σ amount = total. Only cash may be over-tendered (change).
  for v_payment in select value from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) loop
    v_method := v_payment ->> 'method';
    if v_method is null or v_method not in ('cash', 'card', 'instapay', 'wallet', 'exchange')
       or jsonb_typeof(v_payment -> 'amount') is distinct from 'number'
       or (v_method = 'exchange' and (v_credit = 0 or v_credit_seen > 0)) then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    if v_method = 'exchange' then
      v_credit_seen := (v_payment ->> 'amount')::numeric;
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
  if v_paid <> v_total or v_credit_seen <> v_credit then
    raise exception 'Payments do not match the total' using errcode = 'P0001', hint = 'payment_mismatch';
  end if;

  -- Receipt number: per-register sequence, owned by the device that sells on the register.
  insert into public.register_counters (register_id, store_id, org_id)
  values (v_register.id, v_store.id, v_store.org_id)
  on conflict do nothing;
  select c.last_seq into v_last_seq from public.register_counters c where c.register_id = v_register.id for update;
  if v_device and (p_order -> 'receipt_seq' is null or jsonb_typeof(p_order -> 'receipt_seq') = 'null') then
    raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if p_order ? 'receipt_seq' and jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'null' then
    if jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'number'
       or (p_order ->> 'receipt_seq')::numeric <> trunc((p_order ->> 'receipt_seq')::numeric)
       or (p_order ->> 'receipt_seq')::numeric not between 1 and v_last_seq + 10000 then
      raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
    end if;
    v_seq := (p_order ->> 'receipt_seq')::numeric;
  else
    v_seq := v_last_seq + 1;
  end if;
  v_receipt := private.receipt_number(v_store.code, v_register.code, v_seq);
  if exists (select 1 from public.orders o where o.register_id = v_register.id and o.receipt_seq = v_seq)
     or exists (select 1 from public.orders o where o.store_id = v_store.id and o.receipt_number = v_receipt) then
    if not v_device then
      raise exception 'Receipt number already used' using errcode = '23505', hint = 'receipt_number_taken';
    end if;
    -- Two devices printed the same number (after a forced takeover): keep both sales, suffix this one.
    loop
      v_dup := v_dup + 1;
      v_receipt := private.receipt_number(v_store.code, v_register.code, v_seq) || '/' || (v_dup + 1);
      exit when not exists (select 1 from public.orders o
                            where (o.register_id = v_register.id and o.receipt_seq = v_seq and o.receipt_dup = v_dup)
                               or (o.store_id = v_store.id and o.receipt_number = v_receipt));
    end loop;
    v_flags := v_flags || jsonb_build_object('kind', 'receipt_number_conflict', 'detail',
      jsonb_build_object('printed', private.receipt_number(v_store.code, v_register.code, v_seq), 'stored', v_receipt));
  end if;
  update public.register_counters set last_seq = greatest(last_seq, v_seq) where register_id = v_register.id;

  insert into public.orders (
    id, org_id, store_id, register_id, shift_id, customer_id, client_uuid, receipt_number, receipt_seq, receipt_dup,
    status, subtotal, discount_total, order_discount_amount, tax_total, total, paid_total, change_due,
    note, created_by, client_created_at, completed_at, discount_approved_by, request_hash, synced_by, sold_offline)
  values (
    v_order_id, v_store.org_id, v_store.id, v_register.id, v_shift.id, v_customer_id, v_client_uuid,
    v_receipt, v_seq, v_dup,
    'completed', v_subtotal, v_discount_total, (v_pricing ->> 'order_discount')::bigint,
    (v_pricing ->> 'tax_total')::bigint, v_total, v_total, v_change,
    v_note, v_actor_id, v_client_created_at, now(), v_approved_by, private.order_request_hash(p_order),
    v_user_id, coalesce((p_order ->> 'offline')::boolean, false))
  returning * into v_order;

  for i in 0 .. jsonb_array_length(v_lines) - 1 loop
    v_line := v_lines -> i;
    v_priced := v_pricing -> 'lines' -> i;
    insert into public.order_items (
      org_id, store_id, order_id, variant_id, name_ar, name_en, sku, sell_by, quantity, unit_price, unit_cost,
      tax_rate_bp, discount_amount, order_discount_share, tax_amount, line_total, sort_order,
      price_source, scale_barcode, catalog_unit_price)
    values (
      v_store.org_id, v_store.id, v_order_id, (v_line ->> 'variant_id')::uuid, v_line ->> 'name_ar',
      v_line ->> 'name_en', v_line ->> 'sku', (v_line ->> 'sell_by')::public.sell_by,
      (v_line ->> 'quantity')::bigint, (v_line ->> 'unit_price')::bigint, (v_line ->> 'unit_cost')::bigint,
      (v_line ->> 'tax_rate_bp')::integer,
      (v_priced ->> 'line_discount')::bigint + (v_priced ->> 'order_discount_share')::bigint,
      (v_priced ->> 'order_discount_share')::bigint, (v_priced ->> 'tax')::bigint,
      (v_priced ->> 'line_total')::bigint, (v_line ->> 'sort_order')::integer,
      v_line ->> 'price_source', v_line ->> 'scale_barcode', (v_line ->> 'catalog_unit_price')::bigint);
  end loop;

  insert into public.payments (
    org_id, store_id, shift_id, client_uuid, kind, order_id, method, amount, tendered_amount, change_amount,
    reference, created_by)
  select v_store.org_id, v_store.id, v_shift.id, (p ->> 'client_uuid')::uuid, 'sale', v_order_id,
         (p ->> 'method')::public.payment_method, (p ->> 'amount')::bigint,
         case when p ->> 'method' = 'cash' then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) end,
         case when p ->> 'method' = 'cash'
              then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) - (p ->> 'amount')::bigint end,
         nullif(btrim(p ->> 'reference'), ''), v_actor_id
  from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) p;

  -- Stock: one sale movement per variant, level rows locked in variant order. Negative stock is allowed.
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
  select v_store.org_id, v_store.id, x.variant_id, -x.qty, 'sale', x.unit_cost, v_order_id, v_actor_id
  from (
    select (l ->> 'variant_id')::uuid as variant_id, sum((l ->> 'quantity')::bigint) as qty,
           max((l ->> 'unit_cost')::bigint) as unit_cost
    from jsonb_array_elements(v_lines) l
    where (l ->> 'track_inventory')::boolean
    group by 1
  ) x
  order by x.variant_id;

  -- Sold while offline: items now below zero go to the manager's review.
  if v_order.sold_offline then
    select v_flags || coalesce(jsonb_agg(jsonb_build_object('kind', 'negative_stock', 'variant_id', lv.variant_id,
                                                            'detail', jsonb_build_object('on_hand', lv.on_hand))), '[]')
      into v_flags
    from public.inventory_levels lv
    where lv.store_id = v_store.id and lv.on_hand < 0
      and lv.variant_id in (select (l ->> 'variant_id')::uuid from jsonb_array_elements(v_lines) l
                            where (l ->> 'track_inventory')::boolean);
  end if;

  for v_flag in select value from jsonb_array_elements(v_flags) loop
    insert into public.sync_flags (org_id, store_id, register_id, order_id, variant_id, kind, detail)
    values (v_store.org_id, v_store.id, v_register.id, v_order_id, (v_flag ->> 'variant_id')::uuid,
            v_flag ->> 'kind', coalesce(v_flag -> 'detail', '{}'));
  end loop;

  -- The cart was held at some point: it is sold now. A failure reported earlier is settled.
  update public.held_orders set status = 'sold', version = version + 1
  where cart_uuid = v_client_uuid and org_id = v_store.org_id and status <> 'sold';
  update public.sync_failures set resolved_at = now(), resolved_by = v_user_id, resolution = 'synced'
  where client_uuid = v_client_uuid and resolved_at is null;

  return private.order_result(v_order, false) || jsonb_build_object('flags', jsonb_array_length(v_flags));
end;
$$;

-- ===========================================================================
-- Pull: everything a register needs to sell offline.
-- p_since: committed cursor ('0' first time). p_upper: null on the first page of a pass, then the
-- value returned. p_after: {table: [xid, id]} positions within the pass. Loop until has_more = false,
-- then store upper as the new cursor. Settings, members and keys come in full on every page.
-- v2: permissions and shift/return settings in full, the drawer owner, and 'returned': what was
-- returned (on any register) against this register's sales of the last 30 days.
-- ===========================================================================
create or replace function public.pos_sync_pull(p_register_id uuid, p_since text, p_upper text, p_after jsonb,
                                     p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_register public.registers%rowtype;
  v_store public.stores%rowtype;
  v_org public.organizations%rowtype;
  v_since xid8 := coalesce(nullif(p_since, ''), '0')::xid8;
  v_upper xid8 := coalesce(nullif(p_upper, '')::xid8, pg_snapshot_xmin(pg_current_snapshot()));
  v_limit integer := least(greatest(coalesce(p_limit, 1000), 1), 2000);
  v_after jsonb := coalesce(p_after, '{}');
  v_more boolean := false;
  v_rows jsonb;
  v_result jsonb := '{}';
  v_last jsonb;
  t text;
  v_ax xid8;
  v_aid uuid;
begin
  select * into v_register from public.registers r
  where r.id = p_register_id and r.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  select * into v_store from public.stores where id = v_register.store_id;
  select * into v_org from public.organizations where id = v_register.org_id;

  foreach t in array array['categories', 'products', 'variants', 'customers', 'stock', 'held', 'returned'] loop
    v_ax := coalesce(v_after -> t ->> 0, '0')::xid8;
    v_aid := coalesce(v_after -> t ->> 1, '00000000-0000-0000-0000-000000000000')::uuid;
    if t = 'categories' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select c.sync_xid sx, c.id, jsonb_build_object('id', c.id, 'parent_id', c.parent_id, 'name_ar', c.name_ar,
                     'name_en', c.name_en, 'sort_order', c.sort_order, 'is_active', c.is_active) j
            from public.categories c
            where c.org_id = v_org.id and c.sync_xid >= v_since and c.sync_xid < v_upper and (c.sync_xid, c.id) > (v_ax, v_aid)
            order by c.sync_xid, c.id limit v_limit) x;
    elsif t = 'products' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select p.sync_xid sx, p.id, jsonb_build_object('id', p.id, 'category_id', p.category_id, 'name_ar', p.name_ar,
                     'name_en', p.name_en, 'tax_rate_bp', p.tax_rate_bp, 'image_path', p.image_path,
                     'search_text', p.search_text, 'is_active', p.is_active) j
            from public.products p
            where p.org_id = v_org.id and p.sync_xid >= v_since and p.sync_xid < v_upper and (p.sync_xid, p.id) > (v_ax, v_aid)
            order by p.sync_xid, p.id limit v_limit) x;
    elsif t = 'variants' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select v.sync_xid sx, v.id, jsonb_build_object('id', v.id, 'product_id', v.product_id, 'name_ar', v.name_ar,
                     'name_en', v.name_en, 'sell_by', v.sell_by, 'price', v.price, 'price_per_kg', v.price_per_kg,
                     'sku', v.sku, 'barcode', v.barcode, 'scale_plu', v.scale_plu,
                     'track_inventory', v.track_inventory, 'low_stock_threshold', v.low_stock_threshold,
                     'sort_order', v.sort_order, 'is_active', v.is_active) j
            from public.product_variants v
            where v.org_id = v_org.id and v.sync_xid >= v_since and v.sync_xid < v_upper and (v.sync_xid, v.id) > (v_ax, v_aid)
            order by v.sync_xid, v.id limit v_limit) x;
    elsif t = 'customers' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select c.sync_xid sx, c.id, jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone,
                     'is_active', c.is_active) j
            from public.customers c
            where c.org_id = v_org.id and c.sync_xid >= v_since and c.sync_xid < v_upper and (c.sync_xid, c.id) > (v_ax, v_aid)
            order by c.sync_xid, c.id limit v_limit) x;
    elsif t = 'stock' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select l.sync_xid sx, l.variant_id id, jsonb_build_object('variant_id', l.variant_id, 'on_hand', l.on_hand) j
            from public.inventory_levels l
            where l.store_id = v_store.id and l.sync_xid >= v_since and l.sync_xid < v_upper
              and (l.sync_xid, l.variant_id) > (v_ax, v_aid)
            order by l.sync_xid, l.variant_id limit v_limit) x;
    elsif t = 'returned' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select ri.sync_xid sx, ri.id, jsonb_build_object('id', ri.id, 'return_client_uuid', r.client_uuid,
                     'order_client_uuid', o.client_uuid, 'order_item_id', ri.order_item_id, 'line', oi.sort_order,
                     'quantity', ri.quantity, 'amount', ri.amount, 'tax_amount', ri.tax_amount) j
            from public.return_items ri
            join public.returns r on r.id = ri.return_id and r.status = 'completed'
            join public.orders o on o.id = r.order_id
            join public.order_items oi on oi.id = ri.order_item_id
            where o.register_id = v_register.id and o.created_at > now() - interval '30 days'
              and ri.sync_xid >= v_since and ri.sync_xid < v_upper and (ri.sync_xid, ri.id) > (v_ax, v_aid)
            order by ri.sync_xid, ri.id limit v_limit) x;
    else
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select h.sync_xid sx, h.cart_uuid id, jsonb_build_object('cart_uuid', h.cart_uuid,
                     'owner_member_id', h.owner_member_id, 'owner_user_id', h.owner_user_id, 'cart', h.cart,
                     'status', h.status, 'version', h.version, 'parked_at', h.parked_at) j
            from public.held_orders h
            where h.register_id = v_register.id and h.sync_xid >= v_since and h.sync_xid < v_upper
              and (h.sync_xid, h.cart_uuid) > (v_ax, v_aid)
            order by h.sync_xid, h.cart_uuid limit v_limit) x;
    end if;
    v_result := v_result || jsonb_build_object(t, v_rows);
    if jsonb_array_length(v_rows) = v_limit then
      v_more := true;
    end if;
    if v_last is not null then
      v_after := v_after || jsonb_build_object(t, v_last);
    end if;
  end loop;

  return v_result || jsonb_build_object(
    'upper', v_upper::text,
    'after', v_after,
    'has_more', v_more,
    'org', jsonb_build_object('id', v_org.id, 'name', v_org.name,
                              'prices_include_tax', v_org.prices_include_tax, 'sync_alert_hours', v_org.sync_alert_hours,
                              'max_offline_approval_bp', v_org.max_offline_approval_bp,
                              'max_offline_approval_amount', v_org.max_offline_approval_amount,
                              'shift_variance_threshold', v_org.shift_variance_threshold,
                              'return_window_days', v_org.return_window_days),
    'permissions', (select coalesce(jsonb_agg(to_jsonb(r) - 'id' - 'org_id' - 'updated_by' - 'created_at' - 'updated_at'), '[]')
                    from public.role_permissions r where r.org_id = v_org.id),
    'store', jsonb_build_object('id', v_store.id, 'name', v_store.name, 'code', v_store.code, 'phone', v_store.phone,
                                'address', v_store.address, 'receipt_header', v_store.receipt_header,
                                'receipt_footer', v_store.receipt_footer, 'scale_barcode', v_store.scale_barcode,
                                'is_active', v_store.is_active),
    'register', jsonb_build_object('id', v_register.id, 'name', v_register.name, 'code', v_register.code,
                                   'is_active', v_register.is_active),
    'last_seq', private.register_last_seq(v_register.id),
    'last_return_seq', coalesce((select c.last_return_seq from public.register_counters c where c.register_id = v_register.id), 0),
    'last_z_seq', coalesce((select c.last_z_seq from public.register_counters c where c.register_id = v_register.id), 0),
    'shift', (select jsonb_build_object('id', sh.id, 'opened_at', sh.opened_at,
                                        'opened_by_name', nullif(btrim(pr.full_name), ''),
                                        'cashier_member_id', sh.cashier_member_id, 'opening_cash', sh.opening_cash)
              from public.shifts sh left join public.profiles pr on pr.id = sh.opened_by
              where sh.register_id = v_register.id and sh.status = 'open'),
    'members', (select coalesce(jsonb_agg(jsonb_build_object(
                  'member_id', m.id, 'user_id', m.user_id, 'name', nullif(btrim(pr.full_name), ''), 'role', m.role,
                  'key_id', k.key_id, 'wrapped', k.wrapped) order by m.role, pr.full_name), '[]')
                from public.org_members m
                left join public.profiles pr on pr.id = m.user_id
                -- Only cashiers' own keys travel: never an owner's or manager's (see member_keys).
                left join private.member_keys k on k.member_id = m.id and k.revoked_at is null
                  and k.register_id is null and m.role = 'cashier'
                where m.org_id = v_org.id and m.status = 'active'
                  and private.member_can_access_store(m.id, v_store.id)),
    -- Keys enrolled on this register that still work; the till drops any other it holds.
    'till_keys', (select coalesce(jsonb_agg(jsonb_build_object('key_id', k.key_id, 'member_id', k.member_id)), '[]')
                  from private.member_keys k join public.org_members m on m.id = k.member_id
                  where k.register_id = v_register.id and k.revoked_at is null and m.status = 'active'
                    and m.role in ('owner', 'manager') and private.member_can_access_store(m.id, v_store.id)));
end;
$$;

-- ===========================================================================
-- Exchange: p = {return: {complete_return payload}, sale: {complete_order payload}}, one
-- transaction. The return's credit, least(return total, sale total), is an 'exchange' refund on
-- the return and an 'exchange' tender on the sale; the rest is refunded or paid in real tenders.
-- Either part failing raises, so nothing of the exchange is written.
-- ===========================================================================
create function public.complete_exchange(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ret jsonb := p -> 'return';
  v_sale jsonb := p -> 'sale';
  v_credit bigint;
  v_sale_result jsonb;
  v_return_result jsonb;
begin
  if jsonb_typeof(v_ret) is distinct from 'object' or jsonb_typeof(v_sale) is distinct from 'object'
     or jsonb_typeof(v_ret -> 'expected_total') is distinct from 'number'
     or jsonb_typeof(v_sale -> 'expected_total') is distinct from 'number'
     or v_ret ->> 'store_id' is distinct from v_sale ->> 'store_id'
     or v_ret ->> 'register_id' is distinct from v_sale ->> 'register_id'
     or v_ret ->> 'client_uuid' = v_sale ->> 'client_uuid' then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_credit := least((v_ret ->> 'expected_total')::numeric, (v_sale ->> 'expected_total')::numeric)::bigint;
  -- A manager dismissed this exchange (reported under its return's key): nothing of it is written.
  if exists (select 1 from public.sync_failures f
             where f.client_uuid::text = v_ret ->> 'client_uuid' and f.resolution = 'dismissed'
               and f.store_id::text = v_ret ->> 'store_id') then
    return jsonb_build_object('dismissed', true);
  end if;

  perform set_config('pos.exchange_credit', v_credit::text, true);
  v_sale_result := public.complete_order(v_sale);
  perform set_config('pos.exchange_credit', '', true);
  if coalesce((v_sale_result ->> 'dismissed')::boolean, false) then
    return jsonb_build_object('dismissed', true);
  end if;
  v_return_result := private.apply_return(v_ret, v_credit, (v_sale_result ->> 'order_id')::uuid);
  if coalesce((v_return_result ->> 'dismissed')::boolean, false) then
    raise exception 'Exchange dismissed' using errcode = 'P0001', hint = 'invalid_payload';
  end if;
  if coalesce((v_sale_result ->> 'replayed')::boolean, false) <> coalesce((v_return_result ->> 'replayed')::boolean, false) then
    raise exception 'This key was already used' using errcode = '23505', hint = 'replay_mismatch';
  end if;
  return jsonb_build_object('sale', v_sale_result, 'return', v_return_result, 'credit', v_credit,
                            'replayed', coalesce((v_sale_result ->> 'replayed')::boolean, false));
exception when others then
  perform set_config('pos.exchange_credit', '', true);
  raise;
end;
$$;

-- ===========================================================================
-- Sync failures for every outbox kind. The key and register of a payload by kind.
-- ===========================================================================
create function private.failure_ref(p_kind text, p jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case p_kind
    when 'exchange' then jsonb_build_object('client_uuid', p -> 'return' -> 'client_uuid',
                                            'store_id', p -> 'return' -> 'store_id', 'register_id', p -> 'return' -> 'register_id')
    when 'close_shift' then jsonb_build_object('client_uuid', p -> 'close_client_uuid',
                                               'store_id', p -> 'store_id', 'register_id', p -> 'register_id')
    else jsonb_build_object('client_uuid', p -> 'client_uuid', 'store_id', p -> 'store_id', 'register_id', p -> 'register_id')
  end;
$$;

-- Did it land after all?
create function private.failure_landed(p_kind text, p_client_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_kind
    when 'sale' then exists (select 1 from public.orders o where o.client_uuid = p_client_uuid)
    when 'return' then exists (select 1 from public.returns r where r.client_uuid = p_client_uuid)
    when 'exchange' then exists (select 1 from public.returns r where r.client_uuid = p_client_uuid)
    when 'close_shift' then exists (select 1 from public.shifts s where s.close_client_uuid = p_client_uuid)
    when 'cash_movement' then exists (select 1 from public.cash_movements m where m.client_uuid = p_client_uuid)
    else false end;
$$;

drop function public.report_sync_failure(jsonb, text, text);
create function public.report_sync_failure(p_payload jsonb, p_hint text, p_detail text, p_kind text default 'sale')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref jsonb;
  v_client_uuid uuid;
  v_register public.registers%rowtype;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' or length(p_payload::text) > 200000
     or p_kind is null or p_kind not in ('sale', 'close_shift', 'cash_movement', 'return', 'exchange', 'pos_events') then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_ref := private.failure_ref(p_kind, p_payload);
  begin
    v_client_uuid := (v_ref ->> 'client_uuid')::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end;
  select r.* into v_register from public.registers r
  where r.id = (v_ref ->> 'register_id')::uuid and r.store_id = (v_ref ->> 'store_id')::uuid
    and r.store_id in (select private.user_store_ids());
  if not found or v_client_uuid is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if private.failure_landed(p_kind, v_client_uuid) then
    return; -- it landed after all
  end if;
  if (select count(*) from public.sync_failures f where f.register_id = v_register.id and f.resolved_at is null) >= 1000 then
    raise exception 'Too many open failures' using errcode = '54000', hint = 'too_many';
  end if;
  insert into public.sync_failures (client_uuid, org_id, store_id, register_id, kind, payload, hint, detail, reported_by)
  values (v_client_uuid, v_register.org_id, v_register.store_id, v_register.id, p_kind, p_payload, left(p_hint, 100),
          left(p_detail, 2000), auth.uid())
  on conflict (client_uuid) do update
    set payload = excluded.payload, hint = excluded.hint, detail = excluded.detail,
        attempts = sync_failures.attempts + 1, last_at = now(), resolved_at = null, resolved_by = null,
        resolution = null
    where sync_failures.store_id = excluded.store_id and sync_failures.reported_by = excluded.reported_by
      and sync_failures.kind = excluded.kind and sync_failures.resolution is distinct from 'dismissed';
end;
$$;

-- Re-runs a refused row from the stored payload, as the member who reported it.
create or replace function public.retry_sync_failure(p_client_uuid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.sync_failures%rowtype;
  v_result jsonb;
  v_hint text;
  v_detail text;
begin
  select * into v_row from public.sync_failures f
  where f.client_uuid = p_client_uuid and f.store_id in (select private.user_store_ids('{owner,manager}'))
  for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  begin
    perform set_config('pos.retry_reported_by', v_row.reported_by::text, true);
    v_result := case v_row.kind
      when 'sale' then public.complete_order(v_row.payload)
      when 'return' then public.complete_return(v_row.payload)
      when 'exchange' then public.complete_exchange(v_row.payload)
      when 'close_shift' then public.close_shift(v_row.payload)
      when 'cash_movement' then public.record_cash_movement(v_row.payload)
      when 'pos_events' then public.record_pos_events(v_row.payload)
    end;
    perform set_config('pos.retry_reported_by', '', true);
  exception when others then
    perform set_config('pos.retry_reported_by', '', true);
    get stacked diagnostics v_hint = pg_exception_hint, v_detail = pg_exception_detail;
    update public.sync_failures
    set attempts = attempts + 1, last_at = now(), hint = coalesce(nullif(v_hint, ''), 'unknown'), detail = v_detail
    where client_uuid = p_client_uuid;
    return jsonb_build_object('ok', false, 'hint', coalesce(nullif(v_hint, ''), 'unknown'), 'detail', v_detail);
  end;
  update public.sync_failures set resolved_at = now(), resolved_by = auth.uid(), resolution = 'synced'
  where client_uuid = p_client_uuid;
  return jsonb_build_object('ok', true, 'receipt_number',
    coalesce(v_result ->> 'receipt_number', v_result -> 'sale' ->> 'receipt_number'));
end;
$$;

-- ===========================================================================
-- X / Z data, with the drawer events of the shift.
-- ===========================================================================
create or replace function public.shift_report(p_shift_id uuid)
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
    'cashier_name', (select nullif(btrim(pr.full_name), '') from public.org_members m
                     join public.profiles pr on pr.id = m.user_id where m.id = v_shift.cashier_member_id),
    'totals', case when v_shift.status = 'closed' then v_shift.close_summary else private.shift_totals(v_shift.id) end,
    'live', private.shift_totals(v_shift.id),
    'events', (select coalesce(jsonb_object_agg(kind, n), '{}')
               from (select e.kind, count(*) as n from public.pos_events e where e.shift_id = v_shift.id group by 1) x),
    'movements', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'kind', m.kind, 'amount', m.amount,
                                                               'reason', m.reason, 'photo_path', m.photo_path,
                                                               'created_at', m.created_at) order by m.created_at), '[]')
                  from public.cash_movements m where m.shift_id = v_shift.id));
end;
$$;

-- ===========================================================================
-- Loss prevention (owners/managers, the branches they manage). One row per member who did
-- anything in the range: voids, refunds, discounts, no-sale opens, overrides, drawer variance.
-- ===========================================================================
create function public.loss_prevention_summary(p_org_id uuid, p_from timestamptz, p_to timestamptz,
                                               p_store_id uuid default null, p_register_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[];
begin
  select coalesce(array_agg(s), '{}') into v_stores
  from private.user_store_ids('{owner,manager}') s
  join public.stores st on st.id = s
  where st.org_id = p_org_id and (p_store_id is null or s = p_store_id);
  if cardinality(v_stores) = 0 or p_from is null or p_to is null or p_to < p_from then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;

  return (
    with ev as (
      select e.member_id,
             count(*) filter (where e.kind = 'void_line') as void_lines,
             coalesce(sum(e.amount) filter (where e.kind = 'void_line'), 0) as void_lines_amount,
             count(*) filter (where e.kind = 'void_cart') as void_carts,
             coalesce(sum(e.amount) filter (where e.kind = 'void_cart'), 0) as void_carts_amount,
             count(*) filter (where e.kind = 'no_sale') as no_sales,
             count(*) filter (where e.kind = 'reprint') as reprints,
             count(*) filter (where e.kind = 'price_override') as overrides
      from public.pos_events e
      where e.store_id = any (v_stores) and (p_register_id is null or e.register_id = p_register_id)
        and e.created_at between p_from and p_to
      group by 1
    ),
    rf as (
      select r.member_id, count(*) as refunds, coalesce(sum(r.total), 0) as refunds_amount,
             count(*) filter (where r.no_receipt) as no_receipt, count(*) filter (where r.late) as late
      from public.returns r
      where r.store_id = any (v_stores) and (p_register_id is null or r.register_id = p_register_id)
        and r.status = 'completed' and r.member_id is not null
        and r.created_at between p_from and p_to
      group by 1
    ),
    ds as (
      select m.id as member_id, count(*) as sales, coalesce(sum(o.total), 0) as sales_amount,
             count(*) filter (where o.discount_total > 0) as discounts,
             coalesce(sum(o.discount_total), 0) as discounts_amount,
             count(*) filter (where o.discount_approved_by is not null) as approved_discounts
      from public.orders o
      join public.org_members m on m.org_id = o.org_id and m.user_id = o.created_by
      where o.store_id = any (v_stores) and (p_register_id is null or o.register_id = p_register_id)
        and o.status = 'completed' and o.created_at between p_from and p_to
      group by 1
    ),
    sh as (
      select s.cashier_member_id as member_id, count(*) as shifts,
             coalesce(sum(s.cash_difference), 0) as variance,
             coalesce(sum(s.cash_difference) filter (where s.cash_difference < 0), 0) as short,
             coalesce(sum(s.cash_difference) filter (where s.cash_difference > 0), 0) as over,
             count(*) filter (where s.variance_status = 'pending') as pending
      from public.shifts s
      where s.store_id = any (v_stores) and (p_register_id is null or s.register_id = p_register_id)
        and s.status = 'closed' and s.cashier_member_id is not null and s.closed_at between p_from and p_to
      group by 1
    ),
    ids as (select member_id from ev union select member_id from rf union select member_id from ds
            union select member_id from sh)
    select coalesce(jsonb_agg(jsonb_build_object(
      'member_id', ids.member_id, 'name', nullif(btrim(pr.full_name), ''), 'role', m.role,
      'void_lines', coalesce(ev.void_lines, 0), 'void_lines_amount', coalesce(ev.void_lines_amount, 0),
      'void_carts', coalesce(ev.void_carts, 0), 'void_carts_amount', coalesce(ev.void_carts_amount, 0),
      'no_sales', coalesce(ev.no_sales, 0), 'reprints', coalesce(ev.reprints, 0), 'overrides', coalesce(ev.overrides, 0),
      'refunds', coalesce(rf.refunds, 0), 'refunds_amount', coalesce(rf.refunds_amount, 0),
      'no_receipt', coalesce(rf.no_receipt, 0), 'late', coalesce(rf.late, 0),
      'sales', coalesce(ds.sales, 0), 'sales_amount', coalesce(ds.sales_amount, 0),
      'discounts', coalesce(ds.discounts, 0), 'discounts_amount', coalesce(ds.discounts_amount, 0),
      'approved_discounts', coalesce(ds.approved_discounts, 0),
      'shifts', coalesce(sh.shifts, 0), 'variance', coalesce(sh.variance, 0), 'short', coalesce(sh.short, 0),
      'over', coalesce(sh.over, 0), 'pending', coalesce(sh.pending, 0))
      order by pr.full_name nulls last), '[]')
    from ids
    join public.org_members m on m.id = ids.member_id
    left join public.profiles pr on pr.id = m.user_id
    left join ev on ev.member_id = ids.member_id
    left join rf on rf.member_id = ids.member_id
    left join ds on ds.member_id = ids.member_id
    left join sh on sh.member_id = ids.member_id
  );
end;
$$;

-- The events behind the summary, newest first, 50 per page. p_kind: void_line, void_cart, no_sale,
-- reprint, price_override, refund, discount, variance (null: all).
create function public.loss_prevention_events(p_org_id uuid, p_from timestamptz, p_to timestamptz,
                                              p_store_id uuid default null, p_register_id uuid default null,
                                              p_member_id uuid default null, p_kind text default null,
                                              p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[];
  v_offset integer := (greatest(coalesce(p_page, 1), 1) - 1) * 50;
begin
  select coalesce(array_agg(s), '{}') into v_stores
  from private.user_store_ids('{owner,manager}') s
  join public.stores st on st.id = s
  where st.org_id = p_org_id and (p_store_id is null or s = p_store_id);
  if cardinality(v_stores) = 0 or p_from is null or p_to is null or p_to < p_from then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;

  return (
    with x as (
      select coalesce(e.client_at, e.created_at) as at, e.kind, e.member_id, e.store_id, e.register_id,
             e.amount, e.quantity, null::text as ref, e.detail || jsonb_build_object('approved', e.approved_by is not null) as detail
      from public.pos_events e
      where e.store_id = any (v_stores) and (p_register_id is null or e.register_id = p_register_id)
        and (p_member_id is null or e.member_id = p_member_id) and (p_kind is null or e.kind = p_kind)
        and e.created_at between p_from and p_to
      union all
      select coalesce(r.client_created_at, r.created_at), 'refund', r.member_id, r.store_id, r.register_id, r.total, null,
             r.receipt_number, jsonb_build_object('no_receipt', r.no_receipt, 'late', r.late, 'kind', r.kind,
                                                  'approved', r.approved_by is not null)
      from public.returns r
      where r.store_id = any (v_stores) and (p_register_id is null or r.register_id = p_register_id)
        and (p_member_id is null or r.member_id = p_member_id) and (p_kind is null or p_kind = 'refund')
        and r.status = 'completed' and r.created_at between p_from and p_to
      union all
      select coalesce(o.client_created_at, o.created_at), 'discount', m.id, o.store_id, o.register_id, o.discount_total,
             null, o.receipt_number, jsonb_build_object('total', o.total, 'approved', o.discount_approved_by is not null)
      from public.orders o
      join public.org_members m on m.org_id = o.org_id and m.user_id = o.created_by
      where o.store_id = any (v_stores) and (p_register_id is null or o.register_id = p_register_id)
        and (p_member_id is null or m.id = p_member_id) and (p_kind is null or p_kind = 'discount')
        and o.status = 'completed' and o.discount_total > 0
        and o.created_at between p_from and p_to
      union all
      select s.closed_at, 'variance', s.cashier_member_id, s.store_id, s.register_id, abs(s.cash_difference), null,
             s.id::text, jsonb_build_object('variance', s.cash_difference, 'status', s.variance_status,
                                            'expected', s.expected_cash, 'counted', s.counted_cash)
      from public.shifts s
      where s.store_id = any (v_stores) and (p_register_id is null or s.register_id = p_register_id)
        and (p_member_id is null or s.cashier_member_id = p_member_id) and (p_kind is null or p_kind = 'variance')
        and s.status = 'closed' and s.cash_difference <> 0 and s.closed_at between p_from and p_to
    )
    select jsonb_build_object(
      'total', (select count(*) from x),
      'rows', coalesce((select jsonb_agg(jsonb_build_object(
          'at', y.at, 'kind', y.kind, 'member_id', y.member_id, 'name', nullif(btrim(pr.full_name), ''),
          'store_name', st.name, 'register_code', rg.code, 'amount', y.amount, 'quantity', y.quantity,
          'ref', y.ref, 'detail', y.detail) order by y.at desc)
        from (select * from x order by at desc limit 50 offset v_offset) y
        left join public.org_members m on m.id = y.member_id
        left join public.profiles pr on pr.id = m.user_id
        left join public.stores st on st.id = y.store_id
        left join public.registers rg on rg.id = y.register_id), '[]'))
  );
end;
$$;

-- ===========================================================================
-- Audit log viewer, 50 per page. Owners: the whole org. Managers: rows about their branches
-- (store_id in the row, or the branch/register itself) and their own actions.
-- ===========================================================================
create function public.search_audit_log(p_org_id uuid, p_from timestamptz default null, p_to timestamptz default null,
                                        p_actor_id uuid default null, p_entity text default null,
                                        p_action text default null, p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner boolean := private.has_role(p_org_id, 'owner');
  v_stores text[];
  v_offset integer := (greatest(coalesce(p_page, 1), 1) - 1) * 50;
begin
  if not v_owner and not private.has_role(p_org_id, 'manager') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select coalesce(array_agg(s::text), '{}') into v_stores from private.user_store_ids('{owner,manager}') s;

  return (
    with x as (
      select a.* from public.audit_log a
      where a.org_id = p_org_id
        and (p_from is null or a.created_at >= p_from) and (p_to is null or a.created_at <= p_to)
        and (p_actor_id is null or a.actor_id = p_actor_id)
        and (p_entity is null or a.entity = p_entity)
        and (p_action is null or a.action = p_action)
        and (v_owner or a.actor_id = auth.uid()
             or coalesce(a.new_data, a.old_data) ->> 'store_id' = any (v_stores)
             or (a.entity = 'stores' and a.entity_id::text = any (v_stores)))
    )
    select jsonb_build_object(
      'total', (select count(*) from x),
      'rows', coalesce((select jsonb_agg(jsonb_build_object(
          'id', y.id, 'at', y.created_at, 'actor_id', y.actor_id, 'actor_name', nullif(btrim(pr.full_name), ''),
          'action', y.action, 'entity', y.entity, 'entity_id', y.entity_id,
          'old_data', y.old_data, 'new_data', y.new_data) order by y.created_at desc, y.id desc)
        from (select * from x order by created_at desc, id desc limit 50 offset v_offset) y
        left join public.profiles pr on pr.id = y.actor_id), '[]'),
      'entities', (select coalesce(jsonb_agg(distinct a.entity), '[]') from public.audit_log a where a.org_id = p_org_id))
  );
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.record_pos_events(jsonb) from public, anon;
grant execute on function public.record_pos_events(jsonb) to authenticated;
revoke all on function public.complete_exchange(jsonb) from public, anon;
grant execute on function public.complete_exchange(jsonb) to authenticated;
revoke all on function public.report_sync_failure(jsonb, text, text, text) from public, anon;
grant execute on function public.report_sync_failure(jsonb, text, text, text) to authenticated;
revoke all on function public.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid) from public, anon;
grant execute on function public.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid) to authenticated;
revoke all on function public.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer) from public, anon;
grant execute on function public.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer) to authenticated;
revoke all on function public.search_audit_log(uuid, timestamptz, timestamptz, uuid, text, text, integer) from public, anon;
grant execute on function public.search_audit_log(uuid, timestamptz, timestamptz, uuid, text, text, integer) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;

-- ===========================================================================
-- Blind count: cashiers can't read the payments their drawer's expected cash is built from
-- (owners/managers only). The till keeps its own copy of what it rang up.
-- ===========================================================================
drop policy payments_select on public.payments;
create policy payments_select on public.payments for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')) or (select private.is_super_admin()));
