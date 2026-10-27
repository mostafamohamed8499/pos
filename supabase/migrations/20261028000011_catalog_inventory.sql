-- 0011 Phase 2: catalog search, barcodes, low-stock thresholds, stock adjustments,
-- category ordering, product import, product images.

-- ===========================================================================
-- Arabic-aware search text
-- ===========================================================================
-- Lowercase, strip tashkeel/tatweel, unify alef/hamza/teh marbuta/alef maqsura forms,
-- and map Arabic-Indic digits to 0-9 so "أحمد", "احمد" and "اَحمد" all match.
create function private.normalize_search(p_text text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select lower(
    translate(
      regexp_replace(coalesce(p_text, ''), '[ً-ٰٟـ]', '', 'g'),
      'أإآٱةىؤئ٠١٢٣٤٥٦٧٨٩',
      'ااااهيوي0123456789'
    )
  );
$$;

alter table public.products add column search_text text not null default '';
create index products_search_text_trgm_idx on public.products using gin (search_text extensions.gin_trgm_ops);
drop index public.products_name_ar_trgm_idx;
drop index public.products_name_en_trgm_idx;

-- search_text = product names + every variant's names, SKU and barcode.
create function private.product_search_text(p_product_id uuid, p_name_ar text, p_name_en text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select private.normalize_search(concat_ws(' ', p_name_ar, p_name_en,
    (select string_agg(concat_ws(' ', v.name_ar, v.name_en, v.sku, v.barcode), ' ')
     from public.product_variants v where v.product_id = p_product_id)));
$$;

-- Products compute their own search_text before write (no extra UPDATE, no audit noise).
create function private.products_set_search_text()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.search_text := private.product_search_text(new.id, new.name_ar, new.name_en);
  return new;
end;
$$;

create trigger set_search_text before insert or update of name_ar, name_en, search_text on public.products
  for each row execute function private.products_set_search_text();

-- Variant changes refresh the parent product.
create function private.variants_refresh_product_search_text()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.products p set search_text = '' where p.id = new.product_id; -- BEFORE trigger recomputes
  return null;
end;
$$;

create trigger refresh_product_search_text
  after insert or update of name_ar, name_en, sku, barcode on public.product_variants
  for each row execute function private.variants_refresh_product_search_text();

-- Audit: ignore updates that only touch derived columns.
create or replace function private.audit_row_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) - 'search_text' end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) - 'search_text' end;
  v_row jsonb := coalesce(v_new, v_old);
  v_org_id uuid;
begin
  if tg_op = 'UPDATE' and (v_old - 'updated_at') = (v_new - 'updated_at') then
    return null;
  end if;

  v_org_id := case
    when tg_table_name = 'organizations' then (v_row ->> 'id')::uuid
    else (v_row ->> 'org_id')::uuid
  end;

  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
  values (v_org_id, auth.uid(), lower(tg_op), tg_table_name, (v_row ->> 'id')::uuid, v_old, v_new);

  return null;
end;
$$;

-- ===========================================================================
-- Images (public bucket, writes restricted below)
-- ===========================================================================
alter table public.products rename column image_url to image_path;
-- Only files this app uploads: {org_id}/{product_id}/{uuid}.webp, inside the product's own folder.
alter table public.products add constraint products_image_path_check check (
  image_path is null
  or (image_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}\.webp$'
      and split_part(image_path, '/', 1) = org_id::text
      and split_part(image_path, '/', 2) = id::text)
);

-- ===========================================================================
-- Low-stock threshold: one per variant, applied in every branch.
-- Pieces for sell_by = 'unit', grams for sell_by = 'weight'. Null = no alert.
-- ===========================================================================
alter table public.product_variants
  add column low_stock_threshold bigint check (low_stock_threshold >= 0);

-- ===========================================================================
-- Generated barcodes: internal EAN-13 "29" + 10-digit per-org sequence + check digit.
-- Prefixes 20-28 are left for scale-printed labels (Phase 3).
-- ===========================================================================
create table public.org_barcode_counters (
  org_id uuid primary key references public.organizations (id),
  next_value bigint not null default 1 check (next_value between 1 and 9999999999),
  updated_at timestamptz not null default now()
);

create function private.ean13_check_digit(p_first12 text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select ((10 - (sum(substr(p_first12, i, 1)::int * case when i % 2 = 0 then 3 else 1 end) % 10)) % 10)::text
  from generate_series(1, 12) as i;
$$;

create function private.assign_variant_barcode()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_code text;
begin
  if new.barcode is not null then
    return new;
  end if;

  loop
    insert into public.org_barcode_counters as c (org_id, next_value)
    values (new.org_id, 2)
    on conflict (org_id) do update set next_value = c.next_value + 1, updated_at = now()
    returning c.next_value - 1 into v_seq;

    v_code := '29' || lpad(v_seq::text, 10, '0');
    v_code := v_code || private.ean13_check_digit(v_code);

    -- Skip codes a user already typed in by hand.
    exit when not exists (
      select 1 from public.product_variants v where v.org_id = new.org_id and v.barcode = v_code
    );
  end loop;

  new.barcode := v_code;
  return new;
end;
$$;

create trigger assign_variant_barcode before insert on public.product_variants
  for each row execute function private.assign_variant_barcode();

-- Changing unit <-> weight would reinterpret existing quantities (12 pieces -> 12 g).
-- Once a variant has stock history, sell_by is fixed; create a new variant instead.
create function private.assert_sell_by_unchanged(p_variant_id uuid, p_sell_by public.sell_by)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.product_variants v
    where v.id = p_variant_id and v.sell_by <> p_sell_by
      and exists (select 1 from public.inventory_movements m where m.variant_id = v.id)
  ) then
    raise exception 'sell_by cannot change on a variant with stock history'
      using errcode = 'P0001', hint = 'sell_by_locked', detail = p_variant_id::text;
  end if;
end;
$$;

-- ===========================================================================
-- Stock adjustments
-- ===========================================================================
-- Stable ledger order: movements written in one transaction share created_at.
alter table public.inventory_movements add column seq bigint generated always as identity;
create index inventory_movements_store_variant_seq_idx on public.inventory_movements (store_id, variant_id, seq);

alter table public.inventory_movements
  add column reason_code text check (reason_code in ('received', 'damaged', 'count', 'correction', 'opening', 'import'));
comment on column public.inventory_movements.reason is 'Free-text note entered by the user';

-- The single entry point for manual stock changes. Locks the level row so a stock
-- count computes its delta from the true current balance.
create function public.adjust_stock(
  p_store_id uuid,
  p_variant_id uuid,
  p_reason text,
  p_quantity bigint,
  p_unit_cost bigint default null,
  p_note text default null,
  p_client_uuid uuid default null
)
returns table (movement_id uuid, qty_delta bigint, on_hand bigint)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  v_on_hand bigint;
  v_delta bigint;
  v_type public.movement_type;
  v_existing public.inventory_movements%rowtype;
  v_movement_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  if p_store_id is null or p_store_id not in (select private.user_store_ids('{owner,manager}')) then
    raise exception 'Not allowed to adjust stock in this branch' using errcode = '42501';
  end if;

  select s.org_id into v_org_id from public.stores s where s.id = p_store_id and s.is_active;
  if v_org_id is null then
    raise exception 'Branch is not active' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.product_variants v
    where v.id = p_variant_id and v.org_id = v_org_id and v.track_inventory
  ) then
    raise exception 'Variant not found' using errcode = 'P0002';
  end if;

  if p_note is not null and char_length(p_note) > 500 then
    raise exception 'Note is too long' using errcode = '22001';
  end if;
  if p_unit_cost is not null and p_unit_cost < 0 then
    raise exception 'Unit cost must be positive' using errcode = '22023';
  end if;

  -- Idempotency: a retried request returns the original result. Only this org's
  -- movements are looked at, so the key reveals nothing about other tenants.
  if p_client_uuid is not null then
    select * into v_existing from public.inventory_movements m
    where m.client_uuid = p_client_uuid and m.org_id = v_org_id;
    if found then
      if v_existing.store_id <> p_store_id or v_existing.variant_id <> p_variant_id then
        raise exception 'Duplicate request' using errcode = '23505';
      end if;
      return query
        select v_existing.id, v_existing.qty_delta, l.on_hand
        from public.inventory_levels l
        where l.store_id = p_store_id and l.variant_id = p_variant_id;
      return;
    end if;
  end if;

  insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  values (p_store_id, p_variant_id, v_org_id, 0)
  on conflict do nothing;

  select l.on_hand into v_on_hand
  from public.inventory_levels l
  where l.store_id = p_store_id and l.variant_id = p_variant_id
  for update;

  case p_reason
    when 'received' then
      if p_quantity is null or p_quantity <= 0 then
        raise exception 'Quantity must be positive' using errcode = '22023';
      end if;
      v_delta := p_quantity;
      v_type := 'purchase';
    when 'damaged' then
      if p_quantity is null or p_quantity <= 0 then
        raise exception 'Quantity must be positive' using errcode = '22023';
      end if;
      v_delta := -p_quantity;
      v_type := 'waste';
    when 'count' then
      if p_quantity is null or p_quantity < 0 then
        raise exception 'Counted quantity cannot be negative' using errcode = '22023';
      end if;
      v_delta := p_quantity - v_on_hand;
      v_type := 'adjustment';
    when 'correction' then
      if p_quantity is null or p_quantity = 0 then
        raise exception 'Correction cannot be zero' using errcode = '22023';
      end if;
      v_delta := p_quantity;
      v_type := 'adjustment';
    else
      raise exception 'Unknown reason %', p_reason using errcode = '22023';
  end case;

  if v_delta = 0 then
    -- A count that matches the system balance: nothing to record.
    return query select null::uuid, 0::bigint, v_on_hand;
    return;
  end if;

  insert into public.inventory_movements (
    org_id, store_id, variant_id, qty_delta, type, reason_code, unit_cost, reason, client_uuid, created_by
  ) values (
    v_org_id, p_store_id, p_variant_id, v_delta, v_type, p_reason,
    case when p_reason = 'received' then p_unit_cost end,
    nullif(btrim(p_note), ''), p_client_uuid, v_user_id
  )
  returning id into v_movement_id;

  return query select v_movement_id, v_delta, v_on_hand + v_delta;
end;
$$;

-- Movement history for one variant in one branch, newest first, with running balance.
create function public.variant_movements(
  p_store_id uuid,
  p_variant_id uuid,
  p_limit integer default 50,
  p_before_seq bigint default null
)
returns table (
  seq bigint,
  id uuid,
  created_at timestamptz,
  type public.movement_type,
  reason_code text,
  note text,
  qty_delta bigint,
  balance_after bigint,
  unit_cost bigint,
  order_id uuid,
  return_id uuid,
  actor_name text,
  total_count bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  with m as (
    select
      m.*,
      sum(m.qty_delta) over (order by m.seq rows unbounded preceding) as balance_after,
      count(*) over () as total_count
    from public.inventory_movements m
    where m.store_id = p_store_id and m.variant_id = p_variant_id
  )
  select m.seq, m.id, m.created_at, m.type, m.reason_code, m.reason, m.qty_delta, m.balance_after,
         m.unit_cost, m.order_id, m.return_id, p.full_name, m.total_count
  from m
  left join public.profiles p on p.id = m.created_by
  where p_before_seq is null or m.seq < p_before_seq
  order by m.seq desc
  limit least(greatest(p_limit, 1), 200);
$$;

-- ===========================================================================
-- Category ordering
-- ===========================================================================
create function public.reorder_categories(p_ids uuid[])
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_ids is null or cardinality(p_ids) = 0 then
    return;
  end if;
  if (select count(distinct org_id) from public.categories where id = any (p_ids)) > 1 then
    raise exception 'Categories belong to different organizations' using errcode = '22023';
  end if;

  update public.categories c
  set sort_order = o.ord
  from unnest(p_ids) with ordinality as o(id, ord)
  where c.id = o.id;
  get diagnostics v_updated = row_count;

  -- RLS hides rows the caller may not edit; refuse partial reorders.
  if v_updated <> cardinality(p_ids) then
    raise exception 'Not allowed to reorder these categories' using errcode = '42501';
  end if;
end;
$$;

-- ===========================================================================
-- Search (security invoker: RLS limits results to the caller's org/branches)
-- ===========================================================================
create function private.like_pattern(p_query text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when nullif(btrim(p_query), '') is null then null
    else '%' || replace(replace(replace(private.normalize_search(btrim(p_query)), '\', '\\'), '%', '\%'), '_', '\_') || '%'
  end;
$$;

-- Search functions are plpgsql so the pattern is computed once (SQL helpers with
-- `set search_path` are never inlined and would otherwise run per row), and the
-- variant JSON is built only for the returned page.

-- One row per product with its variants (for the given branch), worst stock status and total count.
-- p_stock: all | ok | low | out | attention (low + out). p_status: active | archived | all.
create function public.search_products(
  p_store_id uuid,
  p_query text default null,
  p_category_id uuid default null,
  p_stock text default 'all',
  p_status text default 'active',
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  id uuid,
  name_ar text,
  name_en text,
  image_path text,
  category_id uuid,
  category_name_ar text,
  category_name_en text,
  is_active boolean,
  variants jsonb,
  stock_status text,
  total_count bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_pattern text := private.like_pattern(p_query);
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  return query
  with matched as (
    select p.id, p.name_ar, p.name_en, p.image_path, p.category_id, p.is_active
    from public.products p
    where (p_status = 'all' or p.is_active = (p_status = 'active'))
      and (p_category_id is null or p.category_id = p_category_id)
      and (v_pattern is null or p.search_text like v_pattern)
  ),
  vstatus as (
    select v.product_id,
           case
             when bool_or(st = 'out') then 'out'
             when bool_or(st = 'low') then 'low'
             else 'ok'
           end as status
    from (
      select v.product_id,
             case
               when not (v.is_active and v.track_inventory) then null
               when coalesce(l.on_hand, 0) <= 0 then 'out'
               when v.low_stock_threshold is not null and coalesce(l.on_hand, 0) <= v.low_stock_threshold then 'low'
               else 'ok'
             end as st
      from public.product_variants v
      join matched m on m.id = v.product_id
      left join public.inventory_levels l on l.variant_id = v.id and l.store_id = p_store_id
      where p_stock <> 'all' -- without a stock filter, status is computed for the page only
    ) v
    group by v.product_id
  ),
  page as (
    select m.*, count(*) over () as total_count
    from matched m
    left join vstatus s on s.product_id = m.id
    where p_stock = 'all'
       or coalesce(s.status, 'ok') = p_stock
       or (p_stock = 'attention' and s.status in ('low', 'out'))
    order by m.name_ar, m.id
    limit v_limit offset v_offset
  )
  select pg.id, pg.name_ar, pg.name_en, pg.image_path, pg.category_id, c.name_ar, c.name_en, pg.is_active,
         coalesce((
           select jsonb_agg(jsonb_build_object(
             'id', v.id, 'name_ar', v.name_ar, 'name_en', v.name_en, 'sell_by', v.sell_by,
             'price', v.price, 'price_per_kg', v.price_per_kg, 'sku', v.sku, 'barcode', v.barcode,
             'on_hand', coalesce(l.on_hand, 0), 'low_stock_threshold', v.low_stock_threshold,
             'is_active', v.is_active, 'track_inventory', v.track_inventory
           ) order by v.sort_order, v.created_at)
           from public.product_variants v
           left join public.inventory_levels l on l.variant_id = v.id and l.store_id = p_store_id
           where v.product_id = pg.id
         ), '[]'::jsonb),
         coalesce((
           select case
                    when bool_or(coalesce(l.on_hand, 0) <= 0) then 'out'
                    when bool_or(v.low_stock_threshold is not null and coalesce(l.on_hand, 0) <= v.low_stock_threshold) then 'low'
                    else 'ok'
                  end
           from public.product_variants v
           left join public.inventory_levels l on l.variant_id = v.id and l.store_id = p_store_id
           where v.product_id = pg.id and v.is_active and v.track_inventory
         ), 'ok'),
         pg.total_count
  from page pg
  left join public.categories c on c.id = pg.category_id
  order by pg.name_ar, pg.id;
end;
$$;

-- One row per active, stock-tracked variant with its level in the given branch.
-- A query that is exactly a SKU or barcode (a scanner) returns just that variant.
create function public.search_inventory(
  p_store_id uuid,
  p_query text default null,
  p_category_id uuid default null,
  p_stock text default 'all',
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  variant_id uuid,
  product_id uuid,
  product_name_ar text,
  product_name_en text,
  variant_name_ar text,
  variant_name_en text,
  sell_by public.sell_by,
  sku text,
  barcode text,
  category_name_ar text,
  category_name_en text,
  on_hand bigint,
  low_stock_threshold bigint,
  stock_status text,
  total_count bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_query text := nullif(btrim(p_query), '');
  v_pattern text := private.like_pattern(p_query);
  v_exact boolean := false;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 500);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if v_query is not null then
    v_exact := exists (
      select 1 from public.product_variants v where v.sku = v_query or v.barcode = v_query
    );
  end if;

  return query
  with r as (
    select v.id as variant_id, p.id as product_id, p.name_ar as product_name_ar, p.name_en as product_name_en,
           v.name_ar as variant_name_ar, v.name_en as variant_name_en, v.sell_by, v.sku, v.barcode,
           p.category_id, coalesce(l.on_hand, 0) as on_hand, v.low_stock_threshold, v.sort_order,
           case
             when coalesce(l.on_hand, 0) <= 0 then 'out'
             when v.low_stock_threshold is not null and coalesce(l.on_hand, 0) <= v.low_stock_threshold then 'low'
             else 'ok'
           end as stock_status
    from public.products p
    join public.product_variants v on v.product_id = p.id
    left join public.inventory_levels l on l.variant_id = v.id and l.store_id = p_store_id
    where p.is_active and v.is_active and v.track_inventory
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
    where p_stock = 'all'
       or r.stock_status = p_stock
       or (p_stock = 'attention' and r.stock_status in ('low', 'out'))
    order by
      case when p_stock = 'attention' then case r.stock_status when 'out' then 0 else 1 end end,
      r.product_name_ar, r.sort_order, r.variant_id
    limit v_limit offset v_offset
  )
  select pg.variant_id, pg.product_id, pg.product_name_ar, pg.product_name_en, pg.variant_name_ar,
         pg.variant_name_en, pg.sell_by, pg.sku, pg.barcode, c.name_ar, c.name_en, pg.on_hand,
         pg.low_stock_threshold, pg.stock_status, pg.total_count
  from page pg
  left join public.categories c on c.id = pg.category_id
  order by
    case when p_stock = 'attention' then case pg.stock_status when 'out' then 0 else 1 end end,
    pg.product_name_ar, pg.sort_order, pg.variant_id;
end;
$$;

-- Scanner lookups (exact SKU / barcode) without the org prefix.
create index product_variants_barcode_idx on public.product_variants (barcode);
create index product_variants_sku_idx on public.product_variants (sku);

-- ===========================================================================
-- Import (security invoker: RLS + unique constraints apply; one transaction)
-- ===========================================================================
-- p_rows: array of already-validated rows (money in piasters, quantities in base units):
--   {row, name_ar, name_en, variant_ar, variant_en, category, sell_by, price, price_per_kg,
--    cost, sku, barcode, low_stock, stock, active}
-- Existing variants are matched by SKU (or by barcode when the row has no SKU) and updated,
-- so export → edit → import round-trips; other rows create products. Rows that share
-- name_ar + category and have variant_ar become variants of one new product.
create function public.import_products(p_store_id uuid, p_rows jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  r jsonb;
  v_category_id uuid;
  v_product_id uuid;
  v_variant public.product_variants%rowtype;
  v_variant_id uuid;
  v_key text;
  v_groups jsonb := '{}'::jsonb;
  v_created_products integer := 0;
  v_created_variants integer := 0;
  v_updated_variants integer := 0;
  v_created_categories integer := 0;
  v_stock_rows integer := 0;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No rows to import' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception 'Too many rows (max 5000)' using errcode = '22023';
  end if;
  if p_store_id is null or p_store_id not in (select private.user_store_ids('{owner,manager}')) then
    raise exception 'Not allowed to import into this branch' using errcode = '42501';
  end if;

  select s.org_id into v_org_id from public.stores s where s.id = p_store_id;

  for r in select * from jsonb_array_elements(p_rows) loop
    -- Category: match by Arabic or English name (normalized), create if missing.
    v_category_id := null;
    if nullif(btrim(r ->> 'category'), '') is not null then
      select c.id into v_category_id
      from public.categories c
      where c.org_id = v_org_id
        and (private.normalize_search(c.name_ar) = private.normalize_search(btrim(r ->> 'category'))
             or private.normalize_search(c.name_en) = private.normalize_search(btrim(r ->> 'category')))
      order by c.is_active desc, c.created_at
      limit 1;

      if v_category_id is null then
        insert into public.categories (org_id, name_ar, sort_order)
        values (v_org_id, btrim(r ->> 'category'),
                coalesce((select max(sort_order) + 1 from public.categories where org_id = v_org_id), 0))
        returning id into v_category_id;
        v_created_categories := v_created_categories + 1;
      end if;
    end if;

    v_variant := null;
    if nullif(r ->> 'sku', '') is not null then
      select * into v_variant from public.product_variants v
      where v.org_id = v_org_id and v.sku = r ->> 'sku';
    elsif nullif(r ->> 'barcode', '') is not null then
      select * into v_variant from public.product_variants v
      where v.org_id = v_org_id and v.barcode = r ->> 'barcode';
    end if;

    if v_variant.id is not null then
      -- Update existing variant + its product. `active` is per variant (one row = one
      -- variant), so it never archives/restores the whole product.
      perform private.assert_sell_by_unchanged(v_variant.id, (r ->> 'sell_by')::public.sell_by);
      update public.products p set
        name_ar = r ->> 'name_ar',
        name_en = nullif(r ->> 'name_en', ''),
        category_id = v_category_id
      where p.id = v_variant.product_id;

      update public.product_variants v set
        name_ar = nullif(r ->> 'variant_ar', ''),
        name_en = nullif(r ->> 'variant_en', ''),
        sell_by = (r ->> 'sell_by')::public.sell_by,
        price = (r ->> 'price')::bigint,
        price_per_kg = (r ->> 'price_per_kg')::bigint,
        cost = (r ->> 'cost')::bigint,
        barcode = coalesce(nullif(r ->> 'barcode', ''), v.barcode),
        low_stock_threshold = (r ->> 'low_stock')::bigint,
        is_active = coalesce((r ->> 'active')::boolean, v.is_active)
      where v.id = v_variant.id;
      v_updated_variants := v_updated_variants + 1;
    else
      -- Create: group variant rows into one product.
      v_product_id := null;
      if nullif(r ->> 'variant_ar', '') is not null then
        v_key := private.normalize_search(r ->> 'name_ar') || '|' || coalesce(v_category_id::text, '');
        v_product_id := (v_groups ->> v_key)::uuid;
        -- A new variant row for a product that already exists joins that product.
        if v_product_id is null then
          select p.id into v_product_id
          from public.products p
          where p.org_id = v_org_id
            and p.category_id is not distinct from v_category_id
            and private.normalize_search(p.name_ar) = private.normalize_search(r ->> 'name_ar')
          order by p.is_active desc, p.created_at
          limit 1;
          if v_product_id is not null then
            v_groups := v_groups || jsonb_build_object(v_key, v_product_id);
          end if;
        end if;
      end if;

      if v_product_id is null then
        insert into public.products (org_id, category_id, name_ar, name_en, is_active)
        values (v_org_id, v_category_id, r ->> 'name_ar', nullif(r ->> 'name_en', ''),
                coalesce((r ->> 'active')::boolean, true))
        returning id into v_product_id;
        v_created_products := v_created_products + 1;
        if v_key is not null and nullif(r ->> 'variant_ar', '') is not null then
          v_groups := v_groups || jsonb_build_object(v_key, v_product_id);
        end if;
      end if;
      v_key := null;

      insert into public.product_variants (
        org_id, product_id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode,
        low_stock_threshold, is_active, sort_order
      ) values (
        v_org_id, v_product_id, nullif(r ->> 'variant_ar', ''), nullif(r ->> 'variant_en', ''),
        (r ->> 'sell_by')::public.sell_by, (r ->> 'price')::bigint, (r ->> 'price_per_kg')::bigint,
        (r ->> 'cost')::bigint, nullif(r ->> 'sku', ''), nullif(r ->> 'barcode', ''),
        (r ->> 'low_stock')::bigint, coalesce((r ->> 'active')::boolean, true),
        (select count(*) from public.product_variants where product_id = v_product_id)
      )
      returning id into v_variant_id;
      v_created_variants := v_created_variants + 1;

      -- Opening stock only for newly created variants, so re-imports never double stock.
      if coalesce((r ->> 'stock')::bigint, 0) > 0 then
        insert into public.inventory_movements (
          org_id, store_id, variant_id, qty_delta, type, reason_code, unit_cost, reason, created_by
        ) values (
          v_org_id, p_store_id, v_variant_id, (r ->> 'stock')::bigint, 'opening', 'import',
          (r ->> 'cost')::bigint, null, v_user_id
        );
        v_stock_rows := v_stock_rows + 1;
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'created_products', v_created_products,
    'created_variants', v_created_variants,
    'updated_variants', v_updated_variants,
    'created_categories', v_created_categories,
    'stock_movements', v_stock_rows
  );
end;
$$;

-- Create or update a product and its variants in one transaction (security invoker: RLS applies).
-- p_product: {org_id, name_ar, name_en, category_id, image_path, is_active}
-- p_variants: [{id?, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode,
--               low_stock_threshold, is_active}]  (money in piasters, quantities in base units)
-- The product id is chosen by the client for new products so images can be uploaded first.
-- Variants are never deleted: omitting one leaves it as is; archive with is_active = false.
create function public.save_product(p_product_id uuid, p_product jsonb, p_variants jsonb)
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
        is_active = coalesce((v ->> 'is_active')::boolean, true),
        sort_order = v_sort
      where id = (v ->> 'id')::uuid and product_id = p_product_id;
      if not found then
        raise exception 'Variant % not found on this product', v ->> 'id' using errcode = 'P0002';
      end if;
    else
      insert into public.product_variants (
        org_id, product_id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode,
        low_stock_threshold, is_active, sort_order
      ) values (
        v_org_id, p_product_id, nullif(v ->> 'name_ar', ''), nullif(v ->> 'name_en', ''),
        (v ->> 'sell_by')::public.sell_by, (v ->> 'price')::bigint, (v ->> 'price_per_kg')::bigint,
        (v ->> 'cost')::bigint, nullif(v ->> 'sku', ''), nullif(v ->> 'barcode', ''),
        (v ->> 'low_stock_threshold')::bigint, coalesce((v ->> 'is_active')::boolean, true), v_sort
      );
    end if;
    v_sort := v_sort + 1;
  end loop;

  return p_product_id;
end;
$$;

-- Read-only lookups the import preview needs (existing SKUs/barcodes in the org).
create function public.catalog_conflicts(p_org_id uuid, p_skus text[], p_barcodes text[])
returns table (
  kind text,
  value text,
  variant_id uuid,
  product_name_ar text,
  sell_by public.sell_by,
  has_movements boolean
)
language sql
stable
security invoker
set search_path = ''
as $$
  with hits as (
    select 'sku' as kind, v.sku as value, v.id, v.product_id, v.sell_by
    from public.product_variants v
    where v.org_id = p_org_id and v.sku = any (p_skus)
    union all
    select 'barcode', v.barcode, v.id, v.product_id, v.sell_by
    from public.product_variants v
    where v.org_id = p_org_id and v.barcode = any (p_barcodes)
  )
  select h.kind, h.value, h.id, p.name_ar, h.sell_by,
         exists (select 1 from public.inventory_movements m where m.variant_id = h.id)
  from hits h join public.products p on p.id = h.product_id;
$$;

-- ===========================================================================
-- RLS for the new table + manual movement policy accepts reason codes
-- ===========================================================================
alter table public.org_barcode_counters enable row level security;
alter table public.org_barcode_counters force row level security;
revoke all on public.org_barcode_counters from anon;
create policy org_barcode_counters_select on public.org_barcode_counters for select to authenticated
  using (org_id in (select private.user_org_ids('{owner,manager}')) or (select private.is_super_admin()));

create trigger protect_identity_columns before update on public.org_barcode_counters
  for each row execute function private.protect_identity_columns();

-- ===========================================================================
-- Storage: product images
-- ===========================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 2097152, array['image/webp', 'image/jpeg', 'image/png'])
on conflict (id) do nothing;

-- Paths are {org_id}/{product_id}/{file}. Reads go through the public URL; these
-- policies govern API access (list/upload/replace/delete).
create policy product_images_select on storage.objects for select to authenticated
  using (
    bucket_id = 'product-images'
    and exists (select 1 from private.user_org_ids() o where o::text = (storage.foldername(name))[1])
  );
create policy product_images_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'product-images'
    and exists (select 1 from private.user_org_ids('{owner,manager}') o where o::text = (storage.foldername(name))[1])
  );
create policy product_images_update on storage.objects for update to authenticated
  using (
    bucket_id = 'product-images'
    and exists (select 1 from private.user_org_ids('{owner,manager}') o where o::text = (storage.foldername(name))[1])
  )
  with check (
    bucket_id = 'product-images'
    and exists (select 1 from private.user_org_ids('{owner,manager}') o where o::text = (storage.foldername(name))[1])
  );
create policy product_images_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'product-images'
    and exists (select 1 from private.user_org_ids('{owner,manager}') o where o::text = (storage.foldername(name))[1])
  );

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.adjust_stock(uuid, uuid, text, bigint, bigint, text, uuid) from public, anon;
revoke all on function public.variant_movements(uuid, uuid, integer, bigint) from public, anon;
revoke all on function public.reorder_categories(uuid[]) from public, anon;
revoke all on function public.search_products(uuid, text, uuid, text, text, integer, integer) from public, anon;
revoke all on function public.search_inventory(uuid, text, uuid, text, integer, integer) from public, anon;
revoke all on function public.import_products(uuid, jsonb) from public, anon;
revoke all on function public.catalog_conflicts(uuid, text[], text[]) from public, anon;
revoke all on function public.save_product(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.save_product(uuid, jsonb, jsonb) to authenticated;
grant execute on function public.adjust_stock(uuid, uuid, text, bigint, bigint, text, uuid) to authenticated;
grant execute on function public.variant_movements(uuid, uuid, integer, bigint) to authenticated;
grant execute on function public.reorder_categories(uuid[]) to authenticated;
grant execute on function public.search_products(uuid, text, uuid, text, text, integer, integer) to authenticated;
grant execute on function public.search_inventory(uuid, text, uuid, text, integer, integer) to authenticated;
grant execute on function public.import_products(uuid, jsonb) to authenticated;
grant execute on function public.catalog_conflicts(uuid, text[], text[]) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;

-- Backfill search text for rows created before this migration.
update public.products set search_text = '';
