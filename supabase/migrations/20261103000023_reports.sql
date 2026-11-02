-- Phase 6: reports & dashboard.
--
-- * Business day: stores.day_cutoff_hour (0-6, default 4). A sale belongs to the local (Africa/Cairo) date of
--   (its time − cutoff hours). A sale's time is the till's time (orders.client_created_at, clamped by the server to
--   the last 30 days), so an offline sale lands on the day it was rung up.
-- * Rollups in private (rpt_*), kept by statement-level AFTER INSERT triggers on the sales tables. They are keyed by
--   local date + hour (hourly) or local date + least(hour, 6) (the rest), never by business date, so a cutoff change
--   applies to history at once: business date = local_date − (bucket hour < cutoff).
--   Every key holds register_id, so two tills never write the same rollup row.
-- * Report RPCs (security definer) for owners (whole org) and managers (their branches). Cashiers and devices get
--   not_allowed. They return raw sums in piasters (grams for weight); the app derives profit and margins.

-- ===========================================================================
-- Settings and the returned-cost snapshot
-- ===========================================================================
alter table public.stores
  add column day_cutoff_hour smallint not null default 4 check (day_cutoff_hour between 0 and 6);

-- Cost of a returned line at the time of the return: the sold line's snapshot, or (no receipt) the variant's cost.
alter table public.return_items add column unit_cost bigint check (unit_cost >= 0);

create function private.return_item_cost()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.unit_cost is null then
    if new.order_item_id is not null then
      select i.unit_cost into new.unit_cost from public.order_items i where i.id = new.order_item_id;
    else
      select v.cost into new.unit_cost from public.product_variants v where v.id = new.variant_id;
    end if;
  end if;
  return new;
end;
$$;
create trigger return_item_cost before insert on public.return_items
  for each row execute function private.return_item_cost();

update public.return_items ri set unit_cost = coalesce(
  (select i.unit_cost from public.order_items i where i.id = ri.order_item_id),
  case when ri.order_item_id is null then (select v.cost from public.product_variants v where v.id = ri.variant_id) end)
where ri.unit_cost is null;

-- Non-sale ledger rows by branch and time (movement report). Sale rows are read from the rollups.
create index inventory_movements_report_idx on public.inventory_movements (store_id, created_at)
  where type <> 'sale';

-- ===========================================================================
-- Definitions (src/lib/business-day.ts mirrors these; shared vectors in tests)
-- ===========================================================================
create function private.report_tz()
returns text
language sql
immutable
set search_path = ''
as $$ select 'Africa/Cairo'::text $$;

create function private.rpt_local(p_at timestamptz)
returns timestamp
language sql
immutable
set search_path = ''
as $$ select p_at at time zone 'Africa/Cairo' $$;

-- Business date of a moment for a store's cutoff hour.
create function private.business_date(p_at timestamptz, p_cutoff integer)
returns date
language sql
immutable
set search_path = ''
as $$ select ((p_at at time zone 'Africa/Cairo') - make_interval(hours => p_cutoff))::date $$;

-- Start of a business date (the moment its cutoff hour begins, local time).
create function private.business_day_start(p_date date, p_cutoff integer)
returns timestamptz
language sql
immutable
set search_path = ''
as $$ select (p_date + make_interval(hours => p_cutoff)) at time zone 'Africa/Cairo' $$;

-- Cost of a line: pieces × unit cost, or round_half_up(grams × cost per kg / 1000). Null when the cost is unknown.
create function private.line_cost(p_sell_by public.sell_by, p_quantity bigint, p_unit_cost bigint)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case
    when p_unit_cost is null then null
    when p_sell_by = 'weight' then (p_quantity * p_unit_cost * 2 + 1000) / 2000
    else p_quantity * p_unit_cost
  end
$$;

-- ===========================================================================
-- Rollups (private: not exposed, read only by the report RPCs)
-- ===========================================================================
create table private.rpt_sales_hourly (
  org_id uuid not null,
  store_id uuid not null,
  local_date date not null,
  hour smallint not null check (hour between 0 and 23),
  register_id uuid,
  member_id uuid,
  orders bigint not null default 0,
  total bigint not null default 0,
  subtotal bigint not null default 0,
  discount_total bigint not null default 0,
  order_discount bigint not null default 0,
  discounted_orders bigint not null default 0,
  approved_discounts bigint not null default 0,
  tax_total bigint not null default 0,
  lines bigint not null default 0,
  cost bigint not null default 0,
  cost_missing_lines bigint not null default 0,
  cost_missing_revenue bigint not null default 0,
  returns bigint not null default 0,
  refund_total bigint not null default 0,
  refund_tax bigint not null default 0,
  returned_cost bigint not null default 0,
  constraint rpt_sales_hourly_key unique nulls not distinct (store_id, local_date, hour, register_id, member_id)
);

create table private.rpt_items_daily (
  org_id uuid not null,
  store_id uuid not null,
  local_date date not null,
  early_hour smallint not null check (early_hour between 0 and 6), -- least(local hour, 6)
  register_id uuid,
  member_id uuid,
  variant_id uuid not null,
  tax_rate_bp integer not null,
  lines bigint not null default 0,
  quantity bigint not null default 0,          -- pieces, or grams
  revenue bigint not null default 0,           -- Σ line_total (tax included)
  tax bigint not null default 0,
  discount bigint not null default 0,
  cost bigint not null default 0,
  cost_missing_lines bigint not null default 0,
  cost_missing_revenue bigint not null default 0,
  returned_quantity bigint not null default 0,
  damaged_quantity bigint not null default 0,
  refund bigint not null default 0,            -- Σ return_items.amount (tax included)
  refund_tax bigint not null default 0,
  returned_cost bigint not null default 0,     -- restocked lines only: a damaged line's cost stays a loss
  constraint rpt_items_daily_key
    unique nulls not distinct (store_id, local_date, early_hour, register_id, member_id, variant_id, tax_rate_bp)
);
create index rpt_items_daily_variant_idx on private.rpt_items_daily (store_id, variant_id, local_date);

create table private.rpt_payments_daily (
  org_id uuid not null,
  store_id uuid not null,
  local_date date not null,
  early_hour smallint not null check (early_hour between 0 and 6),
  register_id uuid,
  member_id uuid,
  kind public.payment_kind not null,
  method public.payment_method not null,
  amount bigint not null default 0,
  payments bigint not null default 0,
  constraint rpt_payments_daily_key
    unique nulls not distinct (store_id, local_date, early_hour, register_id, member_id, kind, method)
);

create table private.rpt_customers_daily (
  org_id uuid not null,
  store_id uuid not null,
  local_date date not null,
  early_hour smallint not null check (early_hour between 0 and 6),
  register_id uuid,
  member_id uuid,
  customer_id uuid not null,
  orders bigint not null default 0,
  total bigint not null default 0,
  tax_total bigint not null default 0,
  returns bigint not null default 0,
  refund_total bigint not null default 0,
  refund_tax bigint not null default 0,
  constraint rpt_customers_daily_key
    unique nulls not distinct (store_id, local_date, early_hour, register_id, member_id, customer_id)
);
create index rpt_customers_daily_customer_idx on private.rpt_customers_daily (customer_id);

alter table private.rpt_sales_hourly enable row level security;
alter table private.rpt_sales_hourly force row level security;
alter table private.rpt_items_daily enable row level security;
alter table private.rpt_items_daily force row level security;
alter table private.rpt_payments_daily enable row level security;
alter table private.rpt_payments_daily force row level security;
alter table private.rpt_customers_daily enable row level security;
alter table private.rpt_customers_daily force row level security;
revoke all on private.rpt_sales_hourly, private.rpt_items_daily, private.rpt_payments_daily, private.rpt_customers_daily
  from public, anon, authenticated;

-- Business date per row (cutoff from the store, now). Filter on local_date too so the key index is used.
create view private.rpt_hourly_v as
  select r.*, r.local_date - (r.hour < s.day_cutoff_hour)::integer as bdate
  from private.rpt_sales_hourly r join public.stores s on s.id = r.store_id;
create view private.rpt_items_v as
  select r.*, r.local_date - (r.early_hour < s.day_cutoff_hour)::integer as bdate
  from private.rpt_items_daily r join public.stores s on s.id = r.store_id;
create view private.rpt_payments_v as
  select r.*, r.local_date - (r.early_hour < s.day_cutoff_hour)::integer as bdate
  from private.rpt_payments_daily r join public.stores s on s.id = r.store_id;
create view private.rpt_customers_v as
  select r.*, r.local_date - (r.early_hour < s.day_cutoff_hour)::integer as bdate
  from private.rpt_customers_daily r join public.stores s on s.id = r.store_id;
revoke all on private.rpt_hourly_v, private.rpt_items_v, private.rpt_payments_v, private.rpt_customers_v
  from public, anon, authenticated;

-- ===========================================================================
-- Rollup maintenance. Each function adds the given rows; rows are sorted by key so concurrent
-- upserts take row locks in the same order.
-- ===========================================================================
create function private.rpt_apply_orders(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with o as (
    select o.*, private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at)) as lt, m.id as mid
    from public.orders o
    left join public.org_members m on m.org_id = o.org_id and m.user_id = o.created_by
    where o.id = any (p_ids) and o.status = 'completed'
  )
  insert into private.rpt_sales_hourly as r (org_id, store_id, local_date, hour, register_id, member_id,
    orders, total, subtotal, discount_total, order_discount, discounted_orders, approved_discounts, tax_total)
  select o.org_id, o.store_id, o.lt::date, extract(hour from o.lt)::smallint, o.register_id, o.mid,
         count(*), sum(o.total), sum(o.subtotal), sum(o.discount_total), sum(o.order_discount_amount),
         count(*) filter (where o.discount_total > 0), count(*) filter (where o.discount_approved_by is not null),
         sum(o.tax_total)
  from o
  group by 1, 2, 3, 4, 5, 6
  order by 2, 3, 4, 5, 6
  on conflict on constraint rpt_sales_hourly_key do update set
    orders = r.orders + excluded.orders, total = r.total + excluded.total, subtotal = r.subtotal + excluded.subtotal,
    discount_total = r.discount_total + excluded.discount_total,
    order_discount = r.order_discount + excluded.order_discount,
    discounted_orders = r.discounted_orders + excluded.discounted_orders,
    approved_discounts = r.approved_discounts + excluded.approved_discounts,
    tax_total = r.tax_total + excluded.tax_total;

  with o as (
    select o.*, private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at)) as lt, m.id as mid
    from public.orders o
    left join public.org_members m on m.org_id = o.org_id and m.user_id = o.created_by
    where o.id = any (p_ids) and o.status = 'completed' and o.customer_id is not null
  )
  insert into private.rpt_customers_daily as r (org_id, store_id, local_date, early_hour, register_id, member_id,
    customer_id, orders, total, tax_total)
  select o.org_id, o.store_id, o.lt::date, least(extract(hour from o.lt), 6)::smallint, o.register_id, o.mid,
         o.customer_id, count(*), sum(o.total), sum(o.tax_total)
  from o
  group by 1, 2, 3, 4, 5, 6, 7
  order by 2, 3, 4, 5, 6, 7
  on conflict on constraint rpt_customers_daily_key do update set
    orders = r.orders + excluded.orders, total = r.total + excluded.total, tax_total = r.tax_total + excluded.tax_total;
end;
$$;

create function private.rpt_apply_order_items(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with l as (
    select o.org_id, i.store_id, private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at)) as lt,
           o.register_id, m.id as member_id, i.variant_id, i.tax_rate_bp, i.quantity, i.line_total, i.tax_amount,
           i.discount_amount, private.line_cost(i.sell_by, i.quantity, i.unit_cost) as cost
    from public.order_items i
    join public.orders o on o.id = i.order_id
    left join public.org_members m on m.org_id = o.org_id and m.user_id = o.created_by
    where i.id = any (p_ids) and o.status = 'completed'
  ),
  h as (
    insert into private.rpt_sales_hourly as r (org_id, store_id, local_date, hour, register_id, member_id,
      lines, cost, cost_missing_lines, cost_missing_revenue)
    select l.org_id, l.store_id, l.lt::date, extract(hour from l.lt)::smallint, l.register_id, l.member_id,
           count(*), coalesce(sum(l.cost), 0), count(*) filter (where l.cost is null),
           coalesce(sum(l.line_total) filter (where l.cost is null), 0)
    from l
    group by 1, 2, 3, 4, 5, 6
    order by 2, 3, 4, 5, 6
    on conflict on constraint rpt_sales_hourly_key do update set
      lines = r.lines + excluded.lines, cost = r.cost + excluded.cost,
      cost_missing_lines = r.cost_missing_lines + excluded.cost_missing_lines,
      cost_missing_revenue = r.cost_missing_revenue + excluded.cost_missing_revenue
    returning 1
  )
  insert into private.rpt_items_daily as r (org_id, store_id, local_date, early_hour, register_id, member_id,
    variant_id, tax_rate_bp, lines, quantity, revenue, tax, discount, cost, cost_missing_lines, cost_missing_revenue)
  select l.org_id, l.store_id, l.lt::date, least(extract(hour from l.lt), 6)::smallint, l.register_id, l.member_id,
         l.variant_id, l.tax_rate_bp, count(*), sum(l.quantity), sum(l.line_total), sum(l.tax_amount),
         sum(l.discount_amount), coalesce(sum(l.cost), 0), count(*) filter (where l.cost is null),
         coalesce(sum(l.line_total) filter (where l.cost is null), 0)
  from l
  group by 1, 2, 3, 4, 5, 6, 7, 8
  order by 2, 3, 4, 5, 6, 7, 8
  on conflict on constraint rpt_items_daily_key do update set
    lines = r.lines + excluded.lines, quantity = r.quantity + excluded.quantity, revenue = r.revenue + excluded.revenue,
    tax = r.tax + excluded.tax, discount = r.discount + excluded.discount, cost = r.cost + excluded.cost,
    cost_missing_lines = r.cost_missing_lines + excluded.cost_missing_lines,
    cost_missing_revenue = r.cost_missing_revenue + excluded.cost_missing_revenue;
end;
$$;

create function private.rpt_apply_returns(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with x as (
    select r.*, private.rpt_local(coalesce(r.client_created_at, r.created_at)) as lt,
           coalesce(r.member_id, m.id) as mid, o.customer_id
    from public.returns r
    left join public.org_members m on m.org_id = r.org_id and m.user_id = r.created_by
    left join public.orders o on o.id = r.order_id
    where r.id = any (p_ids) and r.status = 'completed'
  ),
  h as (
    insert into private.rpt_sales_hourly as t (org_id, store_id, local_date, hour, register_id, member_id,
      returns, refund_total, refund_tax)
    select x.org_id, x.store_id, x.lt::date, extract(hour from x.lt)::smallint, x.register_id, x.mid,
           count(*), sum(x.total), sum(x.tax_total)
    from x
    group by 1, 2, 3, 4, 5, 6
    order by 2, 3, 4, 5, 6
    on conflict on constraint rpt_sales_hourly_key do update set
      returns = t.returns + excluded.returns, refund_total = t.refund_total + excluded.refund_total,
      refund_tax = t.refund_tax + excluded.refund_tax
    returning 1
  )
  insert into private.rpt_customers_daily as t (org_id, store_id, local_date, early_hour, register_id, member_id,
    customer_id, returns, refund_total, refund_tax)
  select x.org_id, x.store_id, x.lt::date, least(extract(hour from x.lt), 6)::smallint, x.register_id, x.mid,
         x.customer_id, count(*), sum(x.total), sum(x.tax_total)
  from x
  where x.customer_id is not null
  group by 1, 2, 3, 4, 5, 6, 7
  order by 2, 3, 4, 5, 6, 7
  on conflict on constraint rpt_customers_daily_key do update set
    returns = t.returns + excluded.returns, refund_total = t.refund_total + excluded.refund_total,
    refund_tax = t.refund_tax + excluded.refund_tax;
end;
$$;

create function private.rpt_apply_return_items(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with l as (
    select r.org_id, ri.store_id, private.rpt_local(coalesce(r.client_created_at, r.created_at)) as lt,
           r.register_id, coalesce(r.member_id, m.id) as member_id, ri.variant_id,
           coalesce(oi.tax_rate_bp, p.tax_rate_bp) as tax_rate_bp, ri.quantity, ri.amount, ri.tax_amount,
           ri.disposition,
           case when ri.disposition = 'restock'
                then private.line_cost(coalesce(ri.sell_by, oi.sell_by, v.sell_by), ri.quantity, ri.unit_cost) end as cost
    from public.return_items ri
    join public.returns r on r.id = ri.return_id
    join public.product_variants v on v.id = ri.variant_id
    join public.products p on p.id = v.product_id
    left join public.order_items oi on oi.id = ri.order_item_id
    left join public.org_members m on m.org_id = r.org_id and m.user_id = r.created_by
    where ri.id = any (p_ids) and r.status = 'completed'
  ),
  h as (
    insert into private.rpt_sales_hourly as t (org_id, store_id, local_date, hour, register_id, member_id, returned_cost)
    select l.org_id, l.store_id, l.lt::date, extract(hour from l.lt)::smallint, l.register_id, l.member_id,
           coalesce(sum(l.cost), 0)
    from l
    group by 1, 2, 3, 4, 5, 6
    order by 2, 3, 4, 5, 6
    on conflict on constraint rpt_sales_hourly_key do update set returned_cost = t.returned_cost + excluded.returned_cost
    returning 1
  )
  insert into private.rpt_items_daily as t (org_id, store_id, local_date, early_hour, register_id, member_id,
    variant_id, tax_rate_bp, returned_quantity, damaged_quantity, refund, refund_tax, returned_cost)
  select l.org_id, l.store_id, l.lt::date, least(extract(hour from l.lt), 6)::smallint, l.register_id, l.member_id,
         l.variant_id, l.tax_rate_bp, sum(l.quantity), coalesce(sum(l.quantity) filter (where l.disposition = 'damaged'), 0),
         sum(l.amount), sum(l.tax_amount), coalesce(sum(l.cost), 0)
  from l
  group by 1, 2, 3, 4, 5, 6, 7, 8
  order by 2, 3, 4, 5, 6, 7, 8
  on conflict on constraint rpt_items_daily_key do update set
    returned_quantity = t.returned_quantity + excluded.returned_quantity,
    damaged_quantity = t.damaged_quantity + excluded.damaged_quantity,
    refund = t.refund + excluded.refund, refund_tax = t.refund_tax + excluded.refund_tax,
    returned_cost = t.returned_cost + excluded.returned_cost;
end;
$$;

create function private.rpt_apply_payments(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.rpt_payments_daily as t (org_id, store_id, local_date, early_hour, register_id, member_id,
    kind, method, amount, payments)
  select x.org_id, x.store_id, x.lt::date, least(extract(hour from x.lt), 6)::smallint, x.register_id, x.mid,
         x.kind, x.method, sum(x.amount), count(*)
  from (
    select p.org_id, p.store_id, p.kind, p.method, p.amount,
           private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at,
                                      r.client_created_at, r.created_at, p.created_at)) as lt,
           coalesce(o.register_id, r.register_id) as register_id,
           coalesce(r.member_id, m.id) as mid
    from public.payments p
    left join public.orders o on o.id = p.order_id
    left join public.returns r on r.id = p.return_id
    left join public.org_members m on m.org_id = p.org_id and m.user_id = coalesce(o.created_by, r.created_by)
    where p.id = any (p_ids) and p.status = 'completed'
      and (o.id is null or o.status = 'completed') and (r.id is null or r.status = 'completed')
  ) x
  group by 1, 2, 3, 4, 5, 6, 7, 8
  order by 2, 3, 4, 5, 6, 7, 8
  on conflict on constraint rpt_payments_daily_key do update set
    amount = t.amount + excluded.amount, payments = t.payments + excluded.payments;
end;
$$;

-- One trigger function for every sales table (each trigger names its transition table new_rows).
create function private.rpt_rollup_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  select array_agg(id) into v_ids from new_rows;
  if v_ids is null then
    return null;
  end if;
  case tg_table_name
    when 'orders' then perform private.rpt_apply_orders(v_ids);
    when 'order_items' then perform private.rpt_apply_order_items(v_ids);
    when 'returns' then perform private.rpt_apply_returns(v_ids);
    when 'return_items' then perform private.rpt_apply_return_items(v_ids);
    when 'payments' then perform private.rpt_apply_payments(v_ids);
  end case;
  return null;
end;
$$;

create trigger rpt_rollup after insert on public.orders
  referencing new table as new_rows for each statement execute function private.rpt_rollup_trigger();
create trigger rpt_rollup after insert on public.order_items
  referencing new table as new_rows for each statement execute function private.rpt_rollup_trigger();
create trigger rpt_rollup after insert on public.returns
  referencing new table as new_rows for each statement execute function private.rpt_rollup_trigger();
create trigger rpt_rollup after insert on public.return_items
  referencing new table as new_rows for each statement execute function private.rpt_rollup_trigger();
create trigger rpt_rollup after insert on public.payments
  referencing new table as new_rows for each statement execute function private.rpt_rollup_trigger();

-- Sales rows are insert-only through the API, but a void (status) or a direct fix as postgres changes a row: the
-- rollups of the store-days it touched (before and after) are recomputed from the raw rows. Updates that don't
-- change a reported column (orders.returned_total on every return, shift re-pointing) cost nothing.
create function private.rpt_refresh_day(p_store_id uuid, p_date date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start timestamptz := (p_date::timestamp) at time zone 'Africa/Cairo';
  v_orders uuid[];
  v_returns uuid[];
begin
  -- Sales block (never read) until this transaction ends, so a sale committing between the delete and the
  -- recount below can't be counted twice. Only voids and fixes get here; the sale path never does.
  lock table private.rpt_sales_hourly, private.rpt_items_daily, private.rpt_payments_daily, private.rpt_customers_daily
    in exclusive mode;
  delete from private.rpt_sales_hourly where store_id = p_store_id and local_date = p_date;
  delete from private.rpt_items_daily where store_id = p_store_id and local_date = p_date;
  delete from private.rpt_payments_daily where store_id = p_store_id and local_date = p_date;
  delete from private.rpt_customers_daily where store_id = p_store_id and local_date = p_date;
  -- A till time is at most 30 days before the row reached the server, and 5 minutes after.
  select array_agg(o.id) into v_orders from public.orders o
  where o.store_id = p_store_id and o.created_at >= v_start - interval '1 day' and o.created_at < v_start + interval '32 days'
    and private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at))::date = p_date;
  select array_agg(r.id) into v_returns from public.returns r
  where r.store_id = p_store_id and r.created_at >= v_start - interval '1 day' and r.created_at < v_start + interval '32 days'
    and private.rpt_local(coalesce(r.client_created_at, r.created_at))::date = p_date;
  if v_orders is not null then
    perform private.rpt_apply_orders(v_orders);
    perform private.rpt_apply_order_items(array(select i.id from public.order_items i where i.order_id = any (v_orders)));
  end if;
  if v_returns is not null then
    perform private.rpt_apply_returns(v_returns);
    perform private.rpt_apply_return_items(array(select i.id from public.return_items i where i.return_id = any (v_returns)));
  end if;
  perform private.rpt_apply_payments(array(
    select p.id from public.payments p
    where p.store_id = p_store_id
      and (p.order_id = any (coalesce(v_orders, '{}')) or p.return_id = any (coalesce(v_returns, '{}')))));
end;
$$;

create function private.rpt_update_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day record;
begin
  if tg_table_name = 'orders' then
    for v_day in
      select distinct x.store_id, x.d from (
        select o.store_id, private.rpt_local(coalesce(o.client_created_at, o.completed_at, o.created_at))::date as d
        from old_rows o join new_rows n on n.id = o.id
        where (o.status, o.total, o.tax_total, o.discount_total, o.subtotal, o.order_discount_amount,
               o.discount_approved_by, o.client_created_at, o.completed_at, o.customer_id, o.register_id, o.created_by)
          is distinct from (n.status, n.total, n.tax_total, n.discount_total, n.subtotal, n.order_discount_amount,
               n.discount_approved_by, n.client_created_at, n.completed_at, n.customer_id, n.register_id, n.created_by)
        union all
        select n.store_id, private.rpt_local(coalesce(n.client_created_at, n.completed_at, n.created_at))::date
        from old_rows o join new_rows n on n.id = o.id
        where (o.status, o.total, o.tax_total, o.discount_total, o.subtotal, o.order_discount_amount,
               o.discount_approved_by, o.client_created_at, o.completed_at, o.customer_id, o.register_id, o.created_by)
          is distinct from (n.status, n.total, n.tax_total, n.discount_total, n.subtotal, n.order_discount_amount,
               n.discount_approved_by, n.client_created_at, n.completed_at, n.customer_id, n.register_id, n.created_by)
      ) x
    loop
      perform private.rpt_refresh_day(v_day.store_id, v_day.d);
    end loop;
  elsif tg_table_name = 'returns' then
    for v_day in
      select distinct x.store_id, x.d from (
        select o.store_id, private.rpt_local(coalesce(o.client_created_at, o.created_at))::date as d
        from old_rows o join new_rows n on n.id = o.id
        where (o.status, o.total, o.tax_total, o.client_created_at, o.register_id, o.member_id, o.created_by)
          is distinct from (n.status, n.total, n.tax_total, n.client_created_at, n.register_id, n.member_id, n.created_by)
        union all
        select n.store_id, private.rpt_local(coalesce(n.client_created_at, n.created_at))::date
        from old_rows o join new_rows n on n.id = o.id
        where (o.status, o.total, o.tax_total, o.client_created_at, o.register_id, o.member_id, o.created_by)
          is distinct from (n.status, n.total, n.tax_total, n.client_created_at, n.register_id, n.member_id, n.created_by)
      ) x
    loop
      perform private.rpt_refresh_day(v_day.store_id, v_day.d);
    end loop;
  else -- payments: the day of the sale or return they belong to
    for v_day in
      select distinct n.store_id,
             private.rpt_local(coalesce(ord.client_created_at, ord.completed_at, ord.created_at,
                                        r.client_created_at, r.created_at, n.created_at))::date as d
      from old_rows o join new_rows n on n.id = o.id
      left join public.orders ord on ord.id = n.order_id
      left join public.returns r on r.id = n.return_id
      where (o.status, o.amount, o.method, o.kind) is distinct from (n.status, n.amount, n.method, n.kind)
    loop
      perform private.rpt_refresh_day(v_day.store_id, v_day.d);
    end loop;
  end if;
  return null;
end;
$$;
create trigger rpt_rollup_update after update on public.orders
  referencing old table as old_rows new table as new_rows for each statement execute function private.rpt_update_trigger();
create trigger rpt_rollup_update after update on public.returns
  referencing old table as old_rows new table as new_rows for each statement execute function private.rpt_update_trigger();
create trigger rpt_rollup_update after update on public.payments
  referencing old table as old_rows new table as new_rows for each statement execute function private.rpt_update_trigger();

-- Rebuilds an org's rollups from the raw rows (backfill, perf seed, consistency tests).
create function private.rebuild_report_rollups(p_org_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
  v_last uuid;
begin
  delete from private.rpt_sales_hourly where org_id = p_org_id;
  delete from private.rpt_items_daily where org_id = p_org_id;
  delete from private.rpt_payments_daily where org_id = p_org_id;
  delete from private.rpt_customers_daily where org_id = p_org_id;

  v_last := '00000000-0000-0000-0000-000000000000';
  loop
    select array_agg(id order by id) into v_ids
    from (select id from public.orders where org_id = p_org_id and id > v_last order by id limit 250000) x;
    exit when v_ids is null;
    perform private.rpt_apply_orders(v_ids);
    v_last := v_ids[cardinality(v_ids)];
  end loop;
  v_last := '00000000-0000-0000-0000-000000000000';
  loop
    select array_agg(id order by id) into v_ids
    from (select id from public.order_items where org_id = p_org_id and id > v_last order by id limit 250000) x;
    exit when v_ids is null;
    perform private.rpt_apply_order_items(v_ids);
    v_last := v_ids[cardinality(v_ids)];
  end loop;
  v_last := '00000000-0000-0000-0000-000000000000';
  loop
    select array_agg(id order by id) into v_ids
    from (select id from public.returns where org_id = p_org_id and id > v_last order by id limit 250000) x;
    exit when v_ids is null;
    perform private.rpt_apply_returns(v_ids);
    v_last := v_ids[cardinality(v_ids)];
  end loop;
  v_last := '00000000-0000-0000-0000-000000000000';
  loop
    select array_agg(id order by id) into v_ids
    from (select id from public.return_items where org_id = p_org_id and id > v_last order by id limit 250000) x;
    exit when v_ids is null;
    perform private.rpt_apply_return_items(v_ids);
    v_last := v_ids[cardinality(v_ids)];
  end loop;
  v_last := '00000000-0000-0000-0000-000000000000';
  loop
    select array_agg(id order by id) into v_ids
    from (select id from public.payments where org_id = p_org_id and id > v_last order by id limit 250000) x;
    exit when v_ids is null;
    perform private.rpt_apply_payments(v_ids);
    v_last := v_ids[cardinality(v_ids)];
  end loop;
end;
$$;

do $$
declare
  v_org uuid;
begin
  for v_org in select id from public.organizations loop
    perform private.rebuild_report_rollups(v_org);
  end loop;
end;
$$;

-- ===========================================================================
-- Access
-- ===========================================================================
-- Stores the caller may report on: owners every store of the org, managers their branches.
-- Cashiers, devices, other orgs and a manager asking for another branch: not_allowed.
create function private.report_scope(p_org_id uuid, p_store_id uuid)
returns uuid[]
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
  if cardinality(v_stores) = 0 then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  return v_stores;
end;
$$;

create function private.report_range_check(p_from date, p_to date)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'Invalid range' using errcode = '22023', hint = 'invalid_range';
  end if;
end;
$$;

create function public.set_store_day_cutoff(p_store_id uuid, p_hour integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_hour is null or p_hour not between 0 and 6 then
    raise exception 'Invalid cutoff' using errcode = '22023', hint = 'invalid_cutoff';
  end if;
  if not exists (select 1 from private.user_store_ids('{owner,manager}') s where s = p_store_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  update public.stores set day_cutoff_hour = p_hour where id = p_store_id;
end;
$$;

-- ===========================================================================
-- Reports. Business dates p_from..p_to (at most 366 days). Optional store, register, cashier (org member).
-- ===========================================================================

-- Sales by p_group: 'day' (business date), 'hour' (local hour), 'weekday' (ISO 1 = Monday), plus totals.
create function public.report_sales(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                    p_register_id uuid default null, p_member_id uuid default null,
                                    p_group text default 'day')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  if p_group not in ('day', 'hour', 'weekday') then
    raise exception 'Invalid group' using errcode = '22023', hint = 'invalid_range';
  end if;
  return (
    with g as (
      select case p_group when 'day' then h.bdate::text
                          when 'hour' then h.hour::text
                          else extract(isodow from h.bdate)::text end as key,
             grouping(case p_group when 'day' then h.bdate::text
                          when 'hour' then h.hour::text
                          else extract(isodow from h.bdate)::text end) as is_total,
             sum(h.orders) as orders, sum(h.total) as total, sum(h.subtotal) as subtotal,
             sum(h.discount_total) as discount_total, sum(h.order_discount) as order_discount,
             sum(h.discounted_orders) as discounted_orders, sum(h.approved_discounts) as approved_discounts,
             sum(h.tax_total) as tax_total, sum(h.lines) as lines, sum(h.cost) as cost,
             sum(h.cost_missing_lines) as cost_missing_lines, sum(h.cost_missing_revenue) as cost_missing_revenue,
             sum(h.returns) as returns, sum(h.refund_total) as refund_total, sum(h.refund_tax) as refund_tax,
             sum(h.returned_cost) as returned_cost
      from private.rpt_hourly_v h
      where h.store_id = any (v_stores) and h.local_date between p_from and p_to + 1
        and h.bdate between p_from and p_to
        and (p_register_id is null or h.register_id = p_register_id)
        and (p_member_id is null or h.member_id = p_member_id)
      group by grouping sets ((1), ())
    )
    select jsonb_build_object(
      'rows', coalesce((select jsonb_agg(to_jsonb(g) - 'is_total' order by
                          case when p_group = 'day' then g.key else lpad(g.key, 2, '0') end)
                        from g where g.is_total = 0), '[]'),
      'totals', coalesce((select to_jsonb(g) - 'is_total' - 'key' from g where g.is_total = 1), '{}'))
  );
end;
$$;

-- Sales by product, variant or category: quantity (pieces / grams), revenue, cost, returns. Top p_limit by
-- p_sort ('net' = revenue ex tax, 'refund', 'quantity'), plus totals over everything.
create function public.report_items(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                    p_register_id uuid default null, p_member_id uuid default null,
                                    p_by text default 'product', p_sort text default 'net', p_limit integer default 500)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  if p_by not in ('product', 'variant', 'category') or p_sort not in ('net', 'refund', 'quantity') then
    raise exception 'Invalid group' using errcode = '22023', hint = 'invalid_range';
  end if;
  return (
    with base as (
      select case p_by when 'variant' then i.variant_id when 'product' then v.product_id else p.category_id end as id,
             v.sell_by, i.lines, i.quantity, i.revenue, i.tax, i.discount, i.cost, i.cost_missing_lines,
             i.cost_missing_revenue, i.returned_quantity, i.damaged_quantity, i.refund, i.refund_tax, i.returned_cost
      from private.rpt_items_v i
      join public.product_variants v on v.id = i.variant_id
      join public.products p on p.id = v.product_id
      where i.store_id = any (v_stores) and i.local_date between p_from and p_to + 1
        and i.bdate between p_from and p_to
        and (p_register_id is null or i.register_id = p_register_id)
        and (p_member_id is null or i.member_id = p_member_id)
    ),
    g as (
      select b.id, grouping(b.id) as is_total,
             sum(b.lines) as lines,
             coalesce(sum(b.quantity) filter (where b.sell_by = 'unit'), 0) as units,
             coalesce(sum(b.quantity) filter (where b.sell_by = 'weight'), 0) as grams,
             sum(b.revenue) as revenue, sum(b.tax) as tax, sum(b.discount) as discount, sum(b.cost) as cost,
             sum(b.cost_missing_lines) as cost_missing_lines, sum(b.cost_missing_revenue) as cost_missing_revenue,
             coalesce(sum(b.returned_quantity) filter (where b.sell_by = 'unit'), 0) as returned_units,
             coalesce(sum(b.returned_quantity) filter (where b.sell_by = 'weight'), 0) as returned_grams,
             coalesce(sum(b.damaged_quantity) filter (where b.sell_by = 'unit'), 0) as damaged_units,
             coalesce(sum(b.damaged_quantity) filter (where b.sell_by = 'weight'), 0) as damaged_grams,
             sum(b.refund) as refund, sum(b.refund_tax) as refund_tax, sum(b.returned_cost) as returned_cost
      from base b
      group by grouping sets ((b.id), ())
    ),
    top as (
      select g.* from g where g.is_total = 0
      order by case p_sort when 'net' then g.revenue - g.tax when 'refund' then g.refund
                           else g.units * 1000 + g.grams end desc, g.id
      limit greatest(1, least(coalesce(p_limit, 500), 5000))
    )
    select jsonb_build_object(
      'rows', coalesce((
        select jsonb_agg(to_jsonb(t) - 'is_total' || jsonb_build_object(
                 'name_ar', coalesce(case p_by when 'variant' then pr.name_ar || coalesce(' - ' || v.name_ar, '')
                                               when 'product' then pr2.name_ar else c.name_ar end, ''),
                 'name_en', case p_by when 'variant' then coalesce(pr.name_en, pr.name_ar) || coalesce(' - ' || coalesce(v.name_en, v.name_ar), '')
                                      when 'product' then pr2.name_en else c.name_en end,
                 'sku', case when p_by = 'variant' then v.sku end,
                 'sell_by', case when p_by = 'variant' then v.sell_by end)
               order by case p_sort when 'net' then t.revenue - t.tax when 'refund' then t.refund
                                    else t.units * 1000 + t.grams end desc, t.id)
        from top t
        left join public.product_variants v on p_by = 'variant' and v.id = t.id
        left join public.products pr on pr.id = v.product_id
        left join public.products pr2 on p_by = 'product' and pr2.id = t.id
        left join public.categories c on p_by = 'category' and c.id = t.id), '[]'),
      'count', (select count(*) from g where g.is_total = 0),
      'totals', coalesce((select to_jsonb(g) - 'is_total' - 'id' from g where g.is_total = 1), '{}'))
  );
end;
$$;

-- Per cashier (org member): orders, totals, discounts, returns, cost.
create function public.report_cashiers(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                       p_register_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  return (
    with g as (
      select h.member_id,
             sum(h.orders) as orders, sum(h.total) as total, sum(h.subtotal) as subtotal,
             sum(h.discount_total) as discount_total, sum(h.order_discount) as order_discount,
             sum(h.discounted_orders) as discounted_orders, sum(h.approved_discounts) as approved_discounts,
             sum(h.tax_total) as tax_total, sum(h.lines) as lines, sum(h.cost) as cost,
             sum(h.cost_missing_lines) as cost_missing_lines, sum(h.cost_missing_revenue) as cost_missing_revenue,
             sum(h.returns) as returns, sum(h.refund_total) as refund_total, sum(h.refund_tax) as refund_tax,
             sum(h.returned_cost) as returned_cost
      from private.rpt_hourly_v h
      where h.store_id = any (v_stores) and h.local_date between p_from and p_to + 1
        and h.bdate between p_from and p_to
        and (p_register_id is null or h.register_id = p_register_id)
      group by h.member_id
    )
    select jsonb_build_object('rows', coalesce(jsonb_agg(to_jsonb(g) || jsonb_build_object(
             'name', coalesce(nullif(btrim(pr.full_name), ''), u.email), 'role', m.role)
           order by g.total desc), '[]'))
    from g
    left join public.org_members m on m.id = g.member_id
    left join public.profiles pr on pr.id = m.user_id
    left join auth.users u on u.id = m.user_id
  );
end;
$$;

-- Payments by kind (sale / refund) and method.
create function public.report_payments(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                       p_register_id uuid default null, p_member_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  return (
    select jsonb_build_object('rows', coalesce(jsonb_agg(jsonb_build_object(
             'kind', x.kind, 'method', x.method, 'amount', x.amount, 'payments', x.payments)
           order by x.kind, x.method), '[]'))
    from (
      select p.kind, p.method, sum(p.amount) as amount, sum(p.payments) as payments
      from private.rpt_payments_v p
      where p.store_id = any (v_stores) and p.local_date between p_from and p_to + 1
        and p.bdate between p_from and p_to
        and (p_register_id is null or p.register_id = p_register_id)
        and (p_member_id is null or p.member_id = p_member_id)
      group by 1, 2
    ) x
  );
end;
$$;

-- Tax by rate: sales and refunds (tax included in the amounts), and the tax part of each.
create function public.report_taxes(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                    p_register_id uuid default null, p_member_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  return (
    select jsonb_build_object('rows', coalesce(jsonb_agg(to_jsonb(x) order by x.tax_rate_bp), '[]'))
    from (
      select i.tax_rate_bp, sum(i.revenue) as revenue, sum(i.tax) as tax, sum(i.refund) as refund,
             sum(i.refund_tax) as refund_tax
      from private.rpt_items_v i
      where i.store_id = any (v_stores) and i.local_date between p_from and p_to + 1
        and i.bdate between p_from and p_to
        and (p_register_id is null or i.register_id = p_register_id)
        and (p_member_id is null or i.member_id = p_member_id)
      group by 1
    ) x
  );
end;
$$;

-- Top customers by spend (sales minus refunds).
create function public.report_customers(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                        p_register_id uuid default null, p_member_id uuid default null,
                                        p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  return (
    with g as (
      select c.customer_id, sum(c.orders) as orders, sum(c.total) as total, sum(c.tax_total) as tax_total,
             sum(c.returns) as returns, sum(c.refund_total) as refund_total, sum(c.refund_tax) as refund_tax,
             min(c.bdate) filter (where c.orders > 0) as first_date, max(c.bdate) filter (where c.orders > 0) as last_date
      from private.rpt_customers_v c
      where c.store_id = any (v_stores) and c.local_date between p_from and p_to + 1
        and c.bdate between p_from and p_to
        and (p_register_id is null or c.register_id = p_register_id)
        and (p_member_id is null or c.member_id = p_member_id)
      group by 1
    ),
    top as (
      select * from g order by g.total - g.refund_total desc, g.customer_id
      limit greatest(1, least(coalesce(p_limit, 100), 1000))
    )
    select jsonb_build_object(
      'rows', coalesce((select jsonb_agg(to_jsonb(t) || jsonb_build_object('name', cu.name, 'phone', cu.phone)
                                          order by t.total - t.refund_total desc, t.customer_id)
                        from top t join public.customers cu on cu.id = t.customer_id), '[]'),
      'count', (select count(*) from g),
      'totals', (select jsonb_build_object('orders', coalesce(sum(g.orders), 0), 'total', coalesce(sum(g.total), 0),
                                           'refund_total', coalesce(sum(g.refund_total), 0)) from g))
  );
end;
$$;

-- Stock per branch and variant: on hand, value at current cost, low stock, last sale, sold in the last p_days.
-- p_kind: 'valuation' (stock > 0, by value), 'low' (at or under the threshold), 'dead' (stock > 0, no sale in
-- p_days), 'slow' (stock > 0, sold in p_days, longest cover first), 'negative'. Totals cover every row.
create function public.report_stock(p_org_id uuid, p_store_id uuid default null, p_kind text default 'valuation',
                                    p_days integer default 30, p_limit integer default 500)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
  v_days integer := greatest(1, least(coalesce(p_days, 30), 365));
begin
  if p_kind not in ('valuation', 'low', 'dead', 'slow', 'negative') then
    raise exception 'Invalid kind' using errcode = '22023', hint = 'invalid_range';
  end if;
  return (
    with st as (
      select s.id, s.name, s.day_cutoff_hour,
             private.business_date(now(), s.day_cutoff_hour) as today
      from public.stores s where s.id = any (v_stores)
    ),
    sold as (
      select i.store_id, i.variant_id, sum(i.quantity) as sold
      from private.rpt_items_daily i
      join st on st.id = i.store_id
      where i.local_date > st.today - v_days
      group by 1, 2
    ),
    base as (
      select st.id as store_id, st.name as store_name, v.id as variant_id, v.sell_by, v.cost,
             v.low_stock_threshold, l.on_hand,
             pr.name_ar || coalesce(' - ' || v.name_ar, '') as name_ar,
             coalesce(pr.name_en, pr.name_ar) || coalesce(' - ' || coalesce(v.name_en, v.name_ar), '') as name_en,
             v.sku,
             case when l.on_hand > 0 then coalesce(private.line_cost(v.sell_by, l.on_hand, v.cost), 0) else 0 end as value,
             (select max(i.local_date) from private.rpt_items_daily i
              where i.store_id = st.id and i.variant_id = v.id and i.lines > 0) as last_sold,
             coalesce(sd.sold, 0) as sold
      from public.inventory_levels l
      join st on st.id = l.store_id
      left join sold sd on sd.store_id = l.store_id and sd.variant_id = l.variant_id
      join public.product_variants v on v.id = l.variant_id
      join public.products pr on pr.id = v.product_id
      where v.track_inventory and (l.on_hand <> 0 or v.is_active)
    ),
    picked as (
      select b.*,
             case when b.sold > 0 then (b.on_hand * v_days) / b.sold end as cover_days
      from base b
      where case p_kind
              when 'valuation' then b.on_hand > 0
              when 'low' then b.low_stock_threshold is not null and b.on_hand <= b.low_stock_threshold
              when 'dead' then b.on_hand > 0 and b.sold = 0
              when 'slow' then b.on_hand > 0 and b.sold > 0
              else b.on_hand < 0 end
    )
    select jsonb_build_object(
      'rows', coalesce((select jsonb_agg(to_jsonb(x) order by x.ord desc, x.name_ar)
                        from (select p.*, case p_kind when 'slow' then p.cover_days::numeric
                                                       when 'low' then (p.low_stock_threshold - p.on_hand)::numeric
                                                       when 'negative' then (-p.on_hand)::numeric
                                                       else p.value::numeric end as ord
                              from picked p
                              order by ord desc, p.name_ar
                              limit greatest(1, least(coalesce(p_limit, 500), 5000))) x), '[]'),
      'count', (select count(*) from picked),
      'picked_value', (select coalesce(sum(value), 0) from picked),
      'totals', (select jsonb_build_object(
                   'value', coalesce(sum(b.value), 0),
                   'in_stock', count(*) filter (where b.on_hand > 0),
                   'units', coalesce(sum(b.on_hand) filter (where b.on_hand > 0 and b.sell_by = 'unit'), 0),
                   'grams', coalesce(sum(b.on_hand) filter (where b.on_hand > 0 and b.sell_by = 'weight'), 0),
                   'negative', count(*) filter (where b.on_hand < 0),
                   'low', count(*) filter (where b.low_stock_threshold is not null and b.on_hand <= b.low_stock_threshold),
                   'missing_cost', count(*) filter (where b.on_hand > 0 and b.cost is null),
                   'dead', count(*) filter (where b.on_hand > 0 and b.sold = 0))
                 from base b),
      'days', v_days)
  );
end;
$$;

-- Non-sale stock movements (received, counts, corrections, returns, waste…) in a business-date range,
-- newest first, 50 per page, plus a summary by type and reason.
create function public.report_movements(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                        p_type text default null, p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
  v_page integer := greatest(1, coalesce(p_page, 1));
begin
  perform private.report_range_check(p_from, p_to);
  return (
    with mv as (
      select m.*, s.name as store_name
      from public.inventory_movements m
      join public.stores s on s.id = m.store_id
      where m.store_id = any (v_stores) and m.type <> 'sale'
        and m.created_at >= private.business_day_start(p_from, s.day_cutoff_hour)
        and m.created_at < private.business_day_start(p_to + 1, s.day_cutoff_hour)
        and (p_type is null or m.type::text = p_type)
    )
    select jsonb_build_object(
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', x.id, 'created_at', x.created_at, 'store_name', x.store_name, 'type', x.type,
                 'reason_code', x.reason_code, 'reason', x.reason, 'qty_delta', x.qty_delta, 'unit_cost', x.unit_cost,
                 'sell_by', v.sell_by, 'name_ar', pr.name_ar || coalesce(' - ' || v.name_ar, ''),
                 'name_en', coalesce(pr.name_en, pr.name_ar) || coalesce(' - ' || coalesce(v.name_en, v.name_ar), ''),
                 'sku', v.sku, 'by', coalesce(nullif(btrim(p.full_name), ''), u.email))
               order by x.created_at desc, x.seq desc)
        from (select * from mv order by mv.created_at desc, mv.seq desc limit 50 offset (v_page - 1) * 50) x
        join public.product_variants v on v.id = x.variant_id
        join public.products pr on pr.id = v.product_id
        left join public.profiles p on p.id = x.created_by
        left join auth.users u on u.id = x.created_by), '[]'),
      'count', (select count(*) from mv),
      'summary', coalesce((
        select jsonb_agg(to_jsonb(s) order by s.type, s.reason_code)
        from (select mv.type, mv.reason_code, count(*) as movements,
                     coalesce(sum(mv.qty_delta) filter (where v.sell_by = 'unit'), 0) as units,
                     coalesce(sum(mv.qty_delta) filter (where v.sell_by = 'weight'), 0) as grams
              from mv join public.product_variants v on v.id = mv.variant_id
              group by 1, 2) s), '[]'))
  );
end;
$$;

-- Shifts (Z history) opened in the range: counts, expected, variance.
create function public.report_shifts(p_org_id uuid, p_from date, p_to date, p_store_id uuid default null,
                                     p_register_id uuid default null, p_member_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  perform private.report_range_check(p_from, p_to);
  return (
    with sh as (
      select sh.*, s.name as store_name, r.name as register_name,
             coalesce(nullif(btrim(p.full_name), ''), u.email) as cashier_name
      from public.shifts sh
      join public.stores s on s.id = sh.store_id
      join public.registers r on r.id = sh.register_id
      left join public.org_members m on m.id = sh.cashier_member_id
      left join public.profiles p on p.id = m.user_id
      left join auth.users u on u.id = m.user_id
      where sh.store_id = any (v_stores)
        and sh.opened_at >= private.business_day_start(p_from, s.day_cutoff_hour)
        and sh.opened_at < private.business_day_start(p_to + 1, s.day_cutoff_hour)
        and (p_register_id is null or sh.register_id = p_register_id)
        and (p_member_id is null or sh.cashier_member_id = p_member_id)
    )
    select jsonb_build_object(
      'rows', coalesce((select jsonb_agg(jsonb_build_object(
                 'id', sh.id, 'z_number', sh.z_number, 'store_name', sh.store_name, 'register_name', sh.register_name,
                 'cashier_name', sh.cashier_name, 'status', sh.status, 'opened_at', sh.opened_at,
                 'closed_at', sh.closed_at, 'opening_cash', sh.opening_cash, 'expected_cash', sh.expected_cash,
                 'counted_cash', sh.counted_cash, 'cash_difference', sh.cash_difference,
                 'variance_status', sh.variance_status)
               order by sh.opened_at desc)
               from (select * from sh order by sh.opened_at desc limit 1000) sh), '[]'),
      'totals', (select jsonb_build_object(
                   'shifts', count(*), 'closed', count(*) filter (where sh.status = 'closed'),
                   'variance', coalesce(sum(sh.cash_difference), 0),
                   'short', coalesce(sum(sh.cash_difference) filter (where sh.cash_difference < 0), 0),
                   'over', coalesce(sum(sh.cash_difference) filter (where sh.cash_difference > 0), 0),
                   'pending', count(*) filter (where sh.variance_status = 'pending'))
                 from sh))
  );
end;
$$;

-- Dashboard: today (each store's business date) up to the current hour, against yesterday and the same weekday
-- last week up to the same hour; full hourly series of today and yesterday; per-store today; low stock.
create function public.report_dashboard(p_org_id uuid, p_store_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
begin
  return (
    with st as (
      select s.id, s.name, s.day_cutoff_hour as cutoff,
             private.business_date(now(), s.day_cutoff_hour) as today,
             (extract(hour from private.rpt_local(now()))::integer - s.day_cutoff_hour + 24) % 24 as pos
      from public.stores s where s.id = any (v_stores)
    ),
    h as (
      select st.id as store_id, st.name, st.today - h.bdate as ago, h.hour,
             (h.hour - st.cutoff + 24) % 24 <= st.pos as so_far,
             h.orders, h.total, h.tax_total, h.discount_total, h.cost, h.cost_missing_lines, h.returns,
             h.refund_total, h.refund_tax, h.returned_cost
      from private.rpt_hourly_v h
      join st on st.id = h.store_id
      where h.local_date between st.today - 7 and st.today + 1 and h.bdate in (st.today, st.today - 1, st.today - 7)
    ),
    k as (
      select p.period, coalesce(sum(h.orders), 0) as orders, coalesce(sum(h.total), 0) as total,
             coalesce(sum(h.tax_total), 0) as tax_total, coalesce(sum(h.discount_total), 0) as discount_total,
             coalesce(sum(h.cost), 0) as cost, coalesce(sum(h.cost_missing_lines), 0) as cost_missing_lines,
             coalesce(sum(h.returns), 0) as returns, coalesce(sum(h.refund_total), 0) as refund_total,
             coalesce(sum(h.refund_tax), 0) as refund_tax, coalesce(sum(h.returned_cost), 0) as returned_cost
      from (values ('today', 0, true), ('yesterday', 1, true), ('last_week', 7, true), ('yesterday_full', 1, false))
             as p (period, ago, so_far_only)
      left join h on h.ago = p.ago and (not p.so_far_only or h.so_far)
      group by p.period
    )
    select jsonb_build_object(
      'now', now(),
      'stores', (select jsonb_agg(jsonb_build_object('id', st.id, 'name', st.name, 'today', st.today,
                                                    'cutoff', st.cutoff) order by st.name) from st),
      'kpis', (select jsonb_object_agg(k.period, to_jsonb(k) - 'period') from k),
      'hourly', coalesce((select jsonb_agg(jsonb_build_object('hour', x.hour, 'today', x.today, 'yesterday', x.yesterday,
                                                             'today_orders', x.today_orders)
                                           order by x.hour)
                          from (select h.hour, coalesce(sum(h.total) filter (where h.ago = 0), 0) as today,
                                       coalesce(sum(h.total) filter (where h.ago = 1), 0) as yesterday,
                                       coalesce(sum(h.orders) filter (where h.ago = 0), 0) as today_orders
                                from h where h.ago in (0, 1) group by h.hour) x), '[]'),
      'by_store', coalesce((select jsonb_agg(to_jsonb(b) order by b.name) from (
                     select st.id as store_id, st.name,
                            coalesce(sum(h.orders), 0) as orders, coalesce(sum(h.total), 0) as total,
                            coalesce(sum(h.tax_total), 0) as tax_total, coalesce(sum(h.cost), 0) as cost,
                            coalesce(sum(h.returns), 0) as returns, coalesce(sum(h.refund_total), 0) as refund_total,
                            coalesce(sum(h.refund_tax), 0) as refund_tax, coalesce(sum(h.returned_cost), 0) as returned_cost
                     from st left join h on h.store_id = st.id and h.ago = 0
                     group by st.id, st.name) b), '[]'),
      'low_stock', (select jsonb_build_object(
                      'count', count(*),
                      'top', coalesce((select jsonb_agg(to_jsonb(y)) from (
                         select st.name as store_name, v.id as variant_id, v.sell_by, l.on_hand, v.low_stock_threshold,
                                pr.name_ar || coalesce(' - ' || v.name_ar, '') as name_ar,
                                coalesce(pr.name_en, pr.name_ar) || coalesce(' - ' || coalesce(v.name_en, v.name_ar), '') as name_en
                         from public.inventory_levels l
                         join st on st.id = l.store_id
                         join public.product_variants v on v.id = l.variant_id
                         join public.products pr on pr.id = v.product_id
                         where v.is_active and v.track_inventory and v.low_stock_threshold is not null
                           and l.on_hand <= v.low_stock_threshold
                         order by l.on_hand - v.low_stock_threshold, pr.name_ar
                         limit 10) y), '[]'))
                    from public.inventory_levels l
                    join st on st.id = l.store_id
                    join public.product_variants v on v.id = l.variant_id
                    where v.is_active and v.track_inventory and v.low_stock_threshold is not null
                      and l.on_hand <= v.low_stock_threshold))
  );
end;
$$;

-- What may be missing from the numbers: registers holding unsynced rows, registers silent too long with a shift
-- open, and refused sales/returns not settled yet (their till time in the range, or unknown).
create function public.report_completeness(p_org_id uuid, p_store_id uuid default null,
                                           p_from date default null, p_to date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
  v_hours integer;
begin
  select o.sync_alert_hours into v_hours from public.organizations o where o.id = p_org_id;
  return jsonb_build_object(
    'pending', coalesce((
      select jsonb_agg(jsonb_build_object('store_name', s.name, 'register_name', r.name,
                                          'pending_count', d.pending_count, 'oldest_pending_at', d.oldest_pending_at,
                                          'last_seen_at', d.last_seen_at) order by s.name, r.code)
      from public.register_devices d
      join public.registers r on r.id = d.register_id
      join public.stores s on s.id = d.store_id
      where d.store_id = any (v_stores) and d.pending_count > 0
        and (p_to is null or d.oldest_pending_at is null
             or d.oldest_pending_at < private.business_day_start(p_to + 1, s.day_cutoff_hour))), '[]'),
    'silent', coalesce((
      select jsonb_agg(jsonb_build_object('store_name', s.name, 'register_name', r.name, 'last_seen_at', d.last_seen_at)
                       order by s.name, r.code)
      from public.registers r
      join public.stores s on s.id = r.store_id
      join public.register_devices d on d.register_id = r.id and d.released_at is null
      where r.store_id = any (v_stores) and r.is_active
        and d.last_seen_at < now() - make_interval(hours => coalesce(v_hours, 4))
        and d.pending_count = 0
        and exists (select 1 from public.shifts sh where sh.register_id = r.id and sh.status = 'open')), '[]'),
    'failures', (
      select count(*)
      from public.sync_failures f
      join public.stores s on s.id = f.store_id
      where f.store_id = any (v_stores) and f.resolved_at is null and f.kind in ('sale', 'return', 'exchange')
        and (p_from is null
             or private.clamp_device_time(f.payload ->> 'client_created_at') is null
             or private.business_date(private.clamp_device_time(f.payload ->> 'client_created_at'), s.day_cutoff_hour)
                  between p_from and p_to)));
end;
$$;

revoke all on function public.set_store_day_cutoff(uuid, integer) from public, anon;
revoke all on function public.report_sales(uuid, date, date, uuid, uuid, uuid, text) from public, anon;
revoke all on function public.report_items(uuid, date, date, uuid, uuid, uuid, text, text, integer) from public, anon;
revoke all on function public.report_cashiers(uuid, date, date, uuid, uuid) from public, anon;
revoke all on function public.report_payments(uuid, date, date, uuid, uuid, uuid) from public, anon;
revoke all on function public.report_taxes(uuid, date, date, uuid, uuid, uuid) from public, anon;
revoke all on function public.report_customers(uuid, date, date, uuid, uuid, uuid, integer) from public, anon;
revoke all on function public.report_stock(uuid, uuid, text, integer, integer) from public, anon;
revoke all on function public.report_movements(uuid, date, date, uuid, text, integer) from public, anon;
revoke all on function public.report_shifts(uuid, date, date, uuid, uuid, uuid) from public, anon;
revoke all on function public.report_dashboard(uuid, uuid) from public, anon;
revoke all on function public.report_completeness(uuid, uuid, date, date) from public, anon;
grant execute on function public.set_store_day_cutoff(uuid, integer) to authenticated;
grant execute on function public.report_sales(uuid, date, date, uuid, uuid, uuid, text) to authenticated;
grant execute on function public.report_items(uuid, date, date, uuid, uuid, uuid, text, text, integer) to authenticated;
grant execute on function public.report_cashiers(uuid, date, date, uuid, uuid) to authenticated;
grant execute on function public.report_payments(uuid, date, date, uuid, uuid, uuid) to authenticated;
grant execute on function public.report_taxes(uuid, date, date, uuid, uuid, uuid) to authenticated;
grant execute on function public.report_customers(uuid, date, date, uuid, uuid, uuid, integer) to authenticated;
grant execute on function public.report_stock(uuid, uuid, text, integer, integer) to authenticated;
grant execute on function public.report_movements(uuid, date, date, uuid, text, integer) to authenticated;
grant execute on function public.report_shifts(uuid, date, date, uuid, uuid, uuid) to authenticated;
grant execute on function public.report_dashboard(uuid, uuid) to authenticated;
grant execute on function public.report_completeness(uuid, uuid, date, date) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;

-- The rollup writers are for the triggers and the definer functions only (they take any org or store).
revoke execute on function private.rpt_apply_orders(uuid[]), private.rpt_apply_order_items(uuid[]),
  private.rpt_apply_returns(uuid[]), private.rpt_apply_return_items(uuid[]), private.rpt_apply_payments(uuid[]),
  private.rpt_refresh_day(uuid, date), private.rebuild_report_rollups(uuid) from authenticated, service_role;
