-- 0012 POS (Phase 3): sell screen support.
--   * per-store scale label format, per-org cashier discount limit
--   * per-register receipt counters, manager PINs, one-time discount approvals
--   * complete_order: the only write path for sales (order + lines + payments + stock), idempotent on client_uuid
--   * open_shift, pos_variants, pos_find_code, pos_approvers, request_discount_approval, set_my_pin

-- ===========================================================================
-- Settings columns
-- ===========================================================================
alter table public.organizations
  add column max_cashier_discount_bp integer not null default 1000
    check (max_cashier_discount_bp between 0 and 10000);

-- Scale label format (EAN-13): {prefix}{PLU}{value}{check}. value = grams or piasters.
-- value digits = 12 - len(prefix) - plu_length, which must be 4..6.
create function private.valid_scale_format(p_format jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_plu integer;
  v_prefix jsonb;
  v_digits integer;
begin
  if jsonb_typeof(p_format) is distinct from 'object'
     or jsonb_typeof(p_format -> 'prefixes') is distinct from 'array'
     or jsonb_typeof(p_format -> 'plu_length') is distinct from 'number'
     or coalesce(p_format ->> 'value', '') not in ('weight', 'price') then
    return false;
  end if;
  if not (jsonb_array_length(p_format -> 'prefixes') between 1 and 10) then
    return false;
  end if;
  v_plu := (p_format ->> 'plu_length')::numeric;
  if v_plu::numeric <> (p_format ->> 'plu_length')::numeric or v_plu not between 4 and 6 then
    return false;
  end if;
  for v_prefix in select value from jsonb_array_elements(p_format -> 'prefixes') loop
    -- Restricted-circulation prefixes only; "29" is our own generated barcodes.
    if jsonb_typeof(v_prefix) is distinct from 'string' or (v_prefix #>> '{}') !~ '^2[0-8]?$' then
      return false;
    end if;
    v_digits := 12 - char_length(v_prefix #>> '{}') - v_plu;
    if v_digits not between 4 and 6 then
      return false;
    end if;
  end loop;
  return true;
end;
$$;

alter table public.stores
  add column scale_barcode jsonb not null
    default '{"prefixes":["20","21","22","23","24","25","26","27","28"],"plu_length":5,"value":"weight"}'::jsonb
    check (private.valid_scale_format(scale_barcode));

-- Parses a scale label with a store format. Returns no row when the code is not a
-- label of that format (wrong length, prefix or check digit).
create function private.parse_scale_barcode(p_format jsonb, p_code text)
returns table (plu integer, value bigint)
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_prefix text;
  v_plu_len integer := (p_format ->> 'plu_length')::integer;
begin
  if p_code is null or p_code !~ '^[0-9]{13}$'
     or private.ean13_check_digit(left(p_code, 12)) <> right(p_code, 1) then
    return;
  end if;
  -- Longest prefix first, so "21" wins over "2".
  for v_prefix in
    select x from jsonb_array_elements_text(p_format -> 'prefixes') x order by char_length(x) desc, x
  loop
    if left(p_code, char_length(v_prefix)) = v_prefix then
      return query select
        substr(p_code, char_length(v_prefix) + 1, v_plu_len)::integer,
        substr(p_code, char_length(v_prefix) + v_plu_len + 1, 12 - char_length(v_prefix) - v_plu_len)::bigint;
      return;
    end if;
  end loop;
end;
$$;

-- ===========================================================================
-- Sales columns
-- ===========================================================================
alter table public.orders
  add column receipt_seq bigint check (receipt_seq > 0), -- null only for rows written before Phase 3
  add column order_discount_amount bigint not null default 0 check (order_discount_amount >= 0),
  add column discount_approved_by uuid references auth.users (id),
  add constraint orders_register_receipt_seq_key unique (register_id, receipt_seq);

alter table public.order_items
  add column order_discount_share bigint not null default 0 check (order_discount_share >= 0),
  add column price_source text not null default 'catalog' check (price_source in ('catalog', 'scale_label')),
  add column scale_barcode text check (scale_barcode is null or scale_barcode ~ '^[0-9]{13}$'),
  add check (order_discount_share <= discount_amount);

-- ===========================================================================
-- New tables
-- ===========================================================================
create table public.register_counters (
  register_id uuid primary key,
  store_id uuid not null,
  org_id uuid not null,
  last_seq bigint not null default 0 check (last_seq >= 0),
  updated_at timestamptz not null default now(),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index register_counters_store_id_idx on public.register_counters (store_id);
create index register_counters_org_id_idx on public.register_counters (org_id);

-- Approval PINs of owners/managers. The hash is never readable through the API.
create table public.member_pins (
  member_id uuid primary key,
  org_id uuid not null,
  pin_hash text not null,
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (member_id, org_id) references public.org_members (id, org_id) on delete cascade
);
create index member_pins_org_id_idx on public.member_pins (org_id);

-- One-time approvals for a cashier discount above the org limit, bound to one cart.
create table public.discount_approvals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  order_client_uuid uuid not null,
  requested_by uuid not null references auth.users (id),
  approved_by uuid not null references auth.users (id),
  approved_amount bigint not null check (approved_amount > 0),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index discount_approvals_store_idx on public.discount_approvals (store_id, created_at desc);
create index discount_approvals_org_id_idx on public.discount_approvals (org_id);

create trigger set_updated_at before update on public.register_counters
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.member_pins
  for each row execute function private.set_updated_at();

do $$
declare
  t text;
begin
  foreach t in array array['register_counters', 'member_pins', 'discount_approvals'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format(
      'create trigger protect_identity_columns before update on public.%I
         for each row execute function private.protect_identity_columns()', t);
  end loop;
end;
$$;

create trigger prevent_delete before delete on public.discount_approvals
  for each row execute function private.prevent_delete();

-- Read-only through the API; written only by security-definer RPCs.
create policy register_counters_select on public.register_counters for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));

create policy member_pins_select on public.member_pins for select to authenticated
  using (
    member_id in (select m.id from public.org_members m where m.user_id = (select auth.uid()))
    or (select private.is_super_admin())
  );
revoke select on public.member_pins from authenticated;
grant select (member_id, org_id, failed_attempts, locked_until, created_at, updated_at)
  on public.member_pins to authenticated;

create policy discount_approvals_select on public.discount_approvals for select to authenticated
  using (
    store_id in (select private.user_store_ids('{owner,manager}'))
    or requested_by = (select auth.uid())
    or (select private.is_super_admin())
  );

revoke all on public.register_counters, public.member_pins, public.discount_approvals from anon;

-- ===========================================================================
-- Sales are written only by complete_order. Parked carts live on the device.
-- ===========================================================================
drop policy orders_insert on public.orders;
drop policy order_items_insert on public.order_items;
drop policy payments_insert on public.payments;

-- ===========================================================================
-- Pricing (mirrored by src/lib/pricing.ts; both are tested with the same vectors)
-- ===========================================================================
-- a / b rounded half-up, for a >= 0 and b > 0.
create function private.div_round(p_a numeric, p_b numeric)
returns bigint
language sql
immutable
parallel safe
set search_path = ''
as $$
  select floor((p_a * 2 + p_b) / (p_b * 2))::bigint;
$$;

-- {kind: percent, value: basis points 0..10000} | {kind: amount, value: piasters >= 0} | null.
create function private.discount_amount(p_base bigint, p_discount jsonb)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_value numeric;
begin
  if p_discount is null or jsonb_typeof(p_discount) = 'null' then
    return 0;
  end if;
  if jsonb_typeof(p_discount) is distinct from 'object' or jsonb_typeof(p_discount -> 'value') is distinct from 'number' then
    raise exception 'Invalid discount' using errcode = 'P0001', hint = 'invalid_discount';
  end if;
  v_value := (p_discount ->> 'value')::numeric;
  if v_value <> trunc(v_value) or v_value < 0 then
    raise exception 'Invalid discount' using errcode = 'P0001', hint = 'invalid_discount';
  end if;
  case p_discount ->> 'kind'
    when 'percent' then
      if v_value > 10000 then
        raise exception 'Invalid discount' using errcode = 'P0001', hint = 'invalid_discount';
      end if;
      return private.div_round(p_base * v_value, 10000);
    when 'amount' then
      return least(v_value, p_base)::bigint;
    else
      raise exception 'Invalid discount' using errcode = 'P0001', hint = 'invalid_discount';
  end case;
end;
$$;

-- p_lines: [{gross, tax_rate_bp, discount}] in cart order.
-- Line discount first, then the order discount on the sum of nets, allocated to lines
-- proportionally (largest remainder, ties by line order) so the shares add up exactly.
-- Tax per line: included in the price, or added on top.
create function private.price_order(p_lines jsonb, p_order_discount jsonb, p_prices_include_tax boolean)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  n integer := jsonb_array_length(p_lines);
  v_gross bigint[] := '{}';
  v_ldisc bigint[] := '{}';
  v_net bigint[] := '{}';
  v_bp integer[] := '{}';
  v_share bigint[] := '{}';
  v_rem numeric[] := '{}';
  v_sum_net bigint := 0;
  v_odisc bigint;
  v_left bigint;
  v_line jsonb;
  v_tax bigint;
  v_total_line bigint;
  v_out jsonb := '[]';
  v_subtotal bigint := 0;
  v_ldisc_total bigint := 0;
  v_tax_total bigint := 0;
  v_total bigint := 0;
  i integer;
begin
  for i in 1..n loop
    v_line := p_lines -> (i - 1);
    v_gross[i] := (v_line ->> 'gross')::bigint;
    v_bp[i] := coalesce((v_line ->> 'tax_rate_bp')::integer, 0);
    v_ldisc[i] := private.discount_amount(v_gross[i], v_line -> 'discount');
    v_net[i] := v_gross[i] - v_ldisc[i];
    v_sum_net := v_sum_net + v_net[i];
  end loop;

  v_odisc := private.discount_amount(v_sum_net, p_order_discount);
  v_left := v_odisc;
  for i in 1..n loop
    if v_sum_net = 0 then
      v_share[i] := 0;
      v_rem[i] := 0;
    else
      v_share[i] := floor(v_odisc::numeric * v_net[i] / v_sum_net)::bigint;
      v_rem[i] := (v_odisc::numeric * v_net[i]) % v_sum_net;
    end if;
    v_left := v_left - v_share[i];
  end loop;
  for i in
    select r.idx from unnest(v_rem) with ordinality as r(rem, idx)
    order by r.rem desc, r.idx limit v_left
  loop
    v_share[i] := v_share[i] + 1;
  end loop;

  for i in 1..n loop
    v_total_line := v_net[i] - v_share[i];
    if v_bp[i] = 0 then
      v_tax := 0;
    elsif p_prices_include_tax then
      v_tax := private.div_round(v_total_line::numeric * v_bp[i], 10000 + v_bp[i]);
    else
      v_tax := private.div_round(v_total_line::numeric * v_bp[i], 10000);
      v_total_line := v_total_line + v_tax;
    end if;
    v_out := v_out || jsonb_build_object(
      'gross', v_gross[i], 'line_discount', v_ldisc[i], 'order_discount_share', v_share[i],
      'tax', v_tax, 'line_total', v_total_line);
    v_subtotal := v_subtotal + v_gross[i];
    v_ldisc_total := v_ldisc_total + v_ldisc[i];
    v_tax_total := v_tax_total + v_tax;
    v_total := v_total + v_total_line;
  end loop;

  return jsonb_build_object(
    'lines', v_out,
    'subtotal', v_subtotal,
    'line_discount_total', v_ldisc_total,
    'order_discount', v_odisc,
    'discount_total', v_ldisc_total + v_odisc,
    'tax_total', v_tax_total,
    'total', v_total
  );
end;
$$;

-- ===========================================================================
-- Shifts
-- ===========================================================================
-- Opens a shift on a register, or returns the one already open there.
create function public.open_shift(p_register_id uuid, p_opening_cash bigint, p_client_uuid uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_register public.registers%rowtype;
  v_shift public.shifts%rowtype;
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

  select id into v_id from public.shifts where register_id = p_register_id and status = 'open';
  if found then
    return v_id;
  end if;

  insert into public.shifts (org_id, store_id, register_id, client_uuid, opened_by, opening_cash)
  values (v_register.org_id, v_register.store_id, v_register.id, p_client_uuid, v_user_id, p_opening_cash)
  returning id into v_id;
  return v_id;
end;
$$;

-- ===========================================================================
-- Catalog reads for the sell screen (security invoker: RLS applies)
-- ===========================================================================
create function public.pos_variants(
  p_store_id uuid,
  p_query text default null,
  p_category_id uuid default null,
  p_limit integer default 50,
  p_offset integer default 0
)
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
  total_count bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_org_id uuid := (select s.org_id from public.stores s where s.id = p_store_id);
  v_query text := nullif(btrim(p_query), '');
  v_pattern text := private.like_pattern(p_query);
  v_exact boolean := false;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if v_query is not null then
    v_exact := exists (
      select 1 from public.product_variants v
      where v.org_id = v_org_id and v.is_active and (v.sku = v_query or v.barcode = v_query)
    );
  end if;

  return query
  with r as (
    select v.id, p.id as pid, p.name_ar, p.name_en, v.name_ar as vname_ar, v.name_en as vname_en, v.sell_by,
           v.price, v.price_per_kg, p.tax_rate_bp, v.sku, v.barcode, p.image_path, p.category_id,
           v.track_inventory, v.low_stock_threshold, v.sort_order
    from public.products p
    join public.product_variants v on v.product_id = p.id
    where p.org_id = v_org_id and p.is_active and v.is_active
      and (p_category_id is null or p.category_id = p_category_id)
      and (
        v_query is null
        or (v_exact and (v.sku = v_query or v.barcode = v_query))
        or (not v_exact and p.search_text like v_pattern)
      )
  ),
  page as (
    select r.*, count(*) over () as total_count
    from r
    order by r.name_ar, r.sort_order, r.id
    limit v_limit offset v_offset
  )
  select pg.id, pg.pid, pg.name_ar, pg.name_en, pg.vname_ar, pg.vname_en, pg.sell_by, pg.price,
         pg.price_per_kg, pg.tax_rate_bp, pg.sku, pg.barcode, pg.image_path, pg.category_id,
         pg.track_inventory, coalesce(l.on_hand, 0), pg.low_stock_threshold, pg.total_count
  from page pg
  left join public.inventory_levels l on l.variant_id = pg.id and l.store_id = p_store_id
  order by pg.name_ar, pg.sort_order, pg.id;
end;
$$;

-- Exact code lookup for scanners: barcode, then SKU, then a scale label of the store's format.
-- For labels, scale_grams / scale_price carry the parsed value.
create function public.pos_find_code(p_store_id uuid, p_code text)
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
    where v.org_id = v_store.org_id and v.sell_by = 'weight' and v.scale_plu::integer = v_plu;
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

-- ===========================================================================
-- Discount approvals
-- ===========================================================================
create function private.member_can_access_store(p_member_id uuid, p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.org_members m
    join public.stores s on s.org_id = m.org_id and s.id = p_store_id
    where m.id = p_member_id and m.status = 'active'
      and (m.role = 'owner' or exists (
        select 1 from public.member_stores ms where ms.member_id = m.id and ms.store_id = p_store_id))
  );
$$;

-- Owners/managers who can approve in this branch (active, branch access, PIN set).
create function public.pos_approvers(p_store_id uuid)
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
  select m.id, coalesce(nullif(btrim(pr.full_name), ''), u.email::text), m.role
  from public.org_members m
  join public.stores s on s.org_id = m.org_id and s.id = p_store_id
  join public.member_pins mp on mp.member_id = m.id
  left join public.profiles pr on pr.id = m.user_id
  left join auth.users u on u.id = m.user_id
  where m.status = 'active' and m.role in ('owner', 'manager')
    and private.member_can_access_store(m.id, p_store_id)
  order by m.role, 2;
end;
$$;

-- Wrong PINs return {ok:false} instead of raising, so the failure counter commits.
-- 5 failures lock that PIN for 15 minutes.
create function public.request_discount_approval(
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
    if v_pin.failed_attempts + 1 >= 5 then
      update public.member_pins
      set failed_attempts = 0, locked_until = now() + interval '15 minutes'
      where member_id = v_approver.id;
      return jsonb_build_object('ok', false, 'reason', 'locked');
    end if;
    update public.member_pins set failed_attempts = failed_attempts + 1 where member_id = v_approver.id;
    return jsonb_build_object('ok', false, 'reason', 'wrong_pin');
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

-- Owners/managers set their own approval PIN (4-6 digits, not trivial).
create function public.set_my_pin(p_org_id uuid, p_pin text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select m.id into v_member_id from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active' and m.role in ('owner', 'manager');
  if v_member_id is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$'
     or p_pin ~ '^(.)\1+$'
     or position(p_pin in '0123456789') > 0
     or position(p_pin in '9876543210') > 0 then
    raise exception 'PIN too weak' using errcode = '22023', hint = 'weak_pin';
  end if;

  insert into public.member_pins (member_id, org_id, pin_hash)
  values (v_member_id, p_org_id, extensions.crypt(p_pin, extensions.gen_salt('bf', 8)))
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null;
end;
$$;

-- ===========================================================================
-- complete_order: order + lines + payments + stock + receipt number, atomically.
-- Idempotent on client_uuid: a retry returns the original result (replayed = true).
-- The payload is self-contained so Phase 4 offline sync can send it unchanged.
-- ===========================================================================
create function private.order_result(p_order public.orders, p_replayed boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'order_id', p_order.id,
    'receipt_number', p_order.receipt_number,
    'total', p_order.total,
    'paid_total', p_order.paid_total,
    'change_due', p_order.change_due,
    'completed_at', p_order.completed_at,
    'replayed', p_replayed
  );
$$;

create function public.complete_order(p_order jsonb)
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
    return private.order_result(v_existing, true);
  end if;
  if exists (select 1 from public.orders o where o.client_uuid = v_client_uuid) then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;

  -- Shift: the open shift of this register.
  select s.id into v_shift_id from public.shifts s
  where s.id = (p_order ->> 'shift_id')::uuid and s.register_id = v_register.id and s.status = 'open';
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
    v_seq := (p_order ->> 'receipt_seq')::numeric;
    if v_seq < 1 or v_seq::numeric <> (p_order ->> 'receipt_seq')::numeric then
      raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
    end if;
  else
    v_seq := v_last_seq + 1;
  end if;
  if exists (select 1 from public.orders o where o.register_id = v_register.id and o.receipt_seq = v_seq)
     or exists (select 1 from public.orders o where o.store_id = v_store.id
                and o.receipt_number = v_store.code || '-' || v_register.code || '-' || lpad(v_seq::text, 6, '0')) then
    raise exception 'Receipt number already used' using errcode = '23505', hint = 'receipt_number_taken';
  end if;
  update public.register_counters set last_seq = greatest(last_seq, v_seq) where register_id = v_register.id;

  insert into public.orders (
    id, org_id, store_id, register_id, shift_id, customer_id, client_uuid, receipt_number, receipt_seq,
    status, subtotal, discount_total, order_discount_amount, tax_total, total, paid_total, change_due,
    note, created_by, client_created_at, completed_at, discount_approved_by)
  values (
    v_order_id, v_store.org_id, v_store.id, v_register.id, v_shift_id, v_customer_id, v_client_uuid,
    v_store.code || '-' || v_register.code || '-' || lpad(v_seq::text, 6, '0'), v_seq,
    'completed', v_subtotal, v_discount_total, (v_pricing ->> 'order_discount')::bigint,
    (v_pricing ->> 'tax_total')::bigint, v_total, v_total, v_change,
    v_note, v_user_id, (p_order ->> 'client_created_at')::timestamptz, now(), v_approved_by)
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

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.open_shift(uuid, bigint, uuid) from public, anon;
revoke all on function public.pos_variants(uuid, text, uuid, integer, integer) from public, anon;
revoke all on function public.pos_find_code(uuid, text) from public, anon;
revoke all on function public.pos_approvers(uuid) from public, anon;
revoke all on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) from public, anon;
revoke all on function public.set_my_pin(uuid, text) from public, anon;
revoke all on function public.complete_order(jsonb) from public, anon;
grant execute on function public.open_shift(uuid, bigint, uuid) to authenticated;
grant execute on function public.pos_variants(uuid, text, uuid, integer, integer) to authenticated;
grant execute on function public.pos_find_code(uuid, text) to authenticated;
grant execute on function public.pos_approvers(uuid) to authenticated;
grant execute on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) to authenticated;
grant execute on function public.set_my_pin(uuid, text) to authenticated;
grant execute on function public.complete_order(jsonb) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
