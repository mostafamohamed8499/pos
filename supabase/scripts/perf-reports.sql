-- Report performance check: a scratch org with 3 branches, 6 registers, 12 cashiers, 2,000 variants, 5,000
-- customers and 1,000,000 orders over 400 days (~2.5M lines, a payment each, 2% returned), rollups rebuilt from
-- the raw rows, committed and vacuumed like a live database, then every report timed as the owner (each must answer
-- in under 2 s). The scratch org is deleted at the end (and at the start, after an interrupted run).
-- Takes 10–20 minutes. Run:
--   docker exec -i supabase_db_pos psql -U postgres -v ON_ERROR_STOP=1 < supabase/scripts/perf-reports.sql
\timing off
-- Removes the scratch org (also left over from an interrupted run). Sales rows can't be deleted normally,
-- so triggers are off for this.
begin;
set local session_replication_role = replica;
do $$
declare
  v_table record;
begin
  for v_table in
    select c.table_schema, c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.column_name = 'org_id' and c.table_schema in ('public', 'private') and t.table_type = 'BASE TABLE'
  loop
    execute format('delete from %I.%I where org_id = %L', v_table.table_schema, v_table.table_name,
                   'f1000000-0000-4000-8000-000000000001');
  end loop;
  delete from public.organizations where id = 'f1000000-0000-4000-8000-000000000001';
  delete from public.profiles where id in (select id from auth.users where email like 'perf%@perf.invalid');
  delete from auth.users where email like 'perf%@perf.invalid';
end;
$$;
commit;

begin;
set local statement_timeout = 0;
set local work_mem = '256MB';

-- ---------------------------------------------------------------------------
-- Tenant
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select ('f0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'perf' || n || '@perf.invalid', 'authenticated', 'authenticated'
from generate_series(0, 12) n;
insert into public.organizations (id, name, slug, created_by)
values ('f1000000-0000-4000-8000-000000000001', 'Perf org', 'perf-reports-org', 'f0000000-0000-4000-8000-000000000000');
insert into public.org_members (id, org_id, user_id, role)
select ('f2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001',
       ('f0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, case when n = 0 then 'owner' else 'cashier' end::public.org_role
from generate_series(0, 12) n;
insert into public.stores (id, org_id, name, code)
select ('f3000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001', 'Branch ' || n, 'P' || n
from generate_series(1, 3) n;
insert into public.registers (id, org_id, store_id, name, code)
select ('f4000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001',
       ('f3000000-0000-4000-8000-' || lpad((1 + (n - 1) / 2)::text, 12, '0'))::uuid, 'Till ' || n, 'R' || n
from generate_series(1, 6) n;
-- Cashier n works on register 1 + (n - 1) % 6.
insert into public.member_stores (member_id, store_id, org_id)
select ('f2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       ('f3000000-0000-4000-8000-' || lpad((1 + ((n - 1) % 6) / 2)::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001'
from generate_series(1, 12) n;

insert into public.categories (id, org_id, name_ar)
select ('f5000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001', 'صنف ' || n
from generate_series(1, 40) n;
insert into public.products (id, org_id, category_id, name_ar, tax_rate_bp)
select ('f6000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001',
       ('f5000000-0000-4000-8000-' || lpad((1 + n % 40)::text, 12, '0'))::uuid, 'منتج ' || n, case when n % 10 = 0 then 1400 else 0 end
from generate_series(1, 2000) n;
insert into public.product_variants (id, org_id, product_id, sell_by, price, price_per_kg, cost, sku, low_stock_threshold)
select ('f7000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001',
       ('f6000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       case when n % 10 < 7 then 'weight' else 'unit' end::public.sell_by,
       case when n % 10 >= 7 then 500 + n * 3 end, case when n % 10 < 7 then 20000 + n * 40 end,
       case when n % 50 = 0 then null when n % 10 < 7 then 15000 + n * 30 else 350 + n * 2 end,
       'PRF-' || n, case when n % 10 < 7 then 2000 else 10 end
from generate_series(1, 2000) n;
insert into public.customers (id, org_id, name)
select ('f8000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'f1000000-0000-4000-8000-000000000001', 'عميل ' || n
from generate_series(1, 5000) n;
insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, reason_code, created_by)
select 'f1000000-0000-4000-8000-000000000001', s.id, v.id, case when v.sell_by = 'weight' then 50000 else 200 end, 'opening',
       'opening', 'f0000000-0000-4000-8000-000000000000'
from public.stores s cross join public.product_variants v
where s.org_id = 'f1000000-0000-4000-8000-000000000001' and v.org_id = s.org_id and (hashtext(v.id::text || s.id::text) % 10) <> 0;

-- ---------------------------------------------------------------------------
-- 1,000,000 orders (triggers off: the rollups are rebuilt afterwards, which also exercises the rebuild)
-- ---------------------------------------------------------------------------
create temp table po on commit drop as
select g, gen_random_uuid() as id, 1 + (g % 6) as reg, 1 + (g % 6) + 6 * ((g / 6) % 2) as cashier,
       -- 400 days back from now; 09:00–02:00 local, busier in the evening.
       date_trunc('day', now() at time zone 'Africa/Cairo') - make_interval(days => (g % 400)::integer)
         + make_interval(hours => (9 + (g * 7919) % 17)::integer, mins => ((g * 31) % 60)::integer,
                         secs => ((g * 17) % 60)::double precision) as local_at,
       case when g % 3 = 0 then 1 + (g * 13) % 5000 end as customer,
       (1 + (g * 2654435761) % 4)::integer as lines
from generate_series(1::bigint, 1000000) g;
delete from po where local_at > (now() at time zone 'Africa/Cairo');

create temp table pi on commit drop as
select po.id as order_id, po.reg, l, v.id as variant_id, v.sell_by, v.cost, p.tax_rate_bp,
       case when v.sell_by = 'weight' then v.price_per_kg else v.price end as unit_price,
       case when v.sell_by = 'weight' then 100 + ((po.g * 37 + l * 101) % 900) else 1 + ((po.g + l) % 3) end as qty
from po
cross join generate_series(1, 4) l
join public.product_variants v on v.id = ('f7000000-0000-4000-8000-' || lpad((1 + ((po.g * 7 + l * 1301) % 2000))::text, 12, '0'))::uuid
join public.products p on p.id = v.product_id
where l <= po.lines;
alter table pi add column line_total bigint, add column tax bigint;
update pi set line_total = case when sell_by = 'weight' then (qty * unit_price * 2 + 1000) / 2000 else qty * unit_price end;
update pi set tax = case when tax_rate_bp > 0 then (line_total * tax_rate_bp * 2 + 10000 + tax_rate_bp) / (2 * (10000 + tax_rate_bp)) else 0 end;

set local session_replication_role = replica;
insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, receipt_seq, status, subtotal,
                           tax_total, total, paid_total, created_by, client_created_at, completed_at, created_at, customer_id)
select po.id, 'f1000000-0000-4000-8000-000000000001',
       ('f3000000-0000-4000-8000-' || lpad((1 + (po.reg - 1) / 2)::text, 12, '0'))::uuid,
       ('f4000000-0000-4000-8000-' || lpad(po.reg::text, 12, '0'))::uuid, gen_random_uuid(), 'PRF-' || po.g, po.g, 'completed',
       t.total, t.tax, t.total, t.total, ('f0000000-0000-4000-8000-' || lpad(po.cashier::text, 12, '0'))::uuid,
       po.local_at at time zone 'Africa/Cairo', po.local_at at time zone 'Africa/Cairo', po.local_at at time zone 'Africa/Cairo',
       case when po.customer is not null then ('f8000000-0000-4000-8000-' || lpad(po.customer::text, 12, '0'))::uuid end
from po join (select order_id, sum(line_total) as total, sum(tax) as tax from pi group by 1) t on t.order_id = po.id;
insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, unit_cost,
                                tax_rate_bp, tax_amount, line_total, sort_order)
select 'f1000000-0000-4000-8000-000000000001', ('f3000000-0000-4000-8000-' || lpad((1 + (pi.reg - 1) / 2)::text, 12, '0'))::uuid,
       pi.order_id, pi.variant_id, 'x', pi.sell_by, pi.qty, pi.unit_price, pi.cost, pi.tax_rate_bp, pi.tax, pi.line_total, pi.l
from pi;
insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by, created_at)
select o.org_id, o.store_id, 'sale', o.id,
       (array['cash', 'cash', 'cash', 'card', 'instapay', 'wallet'])[1 + (o.receipt_seq % 6)]::public.payment_method,
       o.total, o.created_by, o.created_at
from public.orders o where o.org_id = 'f1000000-0000-4000-8000-000000000001' and o.total > 0;
-- 2% returned: the first line, in full, the next day, restocked (or damaged for every 5th).
create temp table pr on commit drop as
select gen_random_uuid() as id, o.id as order_id, o.store_id, o.register_id, o.created_by, o.created_at + interval '1 day' as at,
       i.id as item_id, i.variant_id, i.quantity, i.line_total, i.tax_amount, o.receipt_seq
from public.orders o
join public.order_items i on i.order_id = o.id and i.sort_order = 1
where o.org_id = 'f1000000-0000-4000-8000-000000000001' and o.receipt_seq % 50 = 0 and o.created_at < now() - interval '1 day';
insert into public.returns (id, org_id, store_id, register_id, order_id, client_uuid, subtotal, tax_total, total, created_by,
                            client_created_at, created_at)
select id, 'f1000000-0000-4000-8000-000000000001', store_id, register_id, order_id, gen_random_uuid(),
       line_total - tax_amount, tax_amount, line_total, created_by, at, at
from pr;
insert into public.return_items (org_id, store_id, return_id, order_item_id, variant_id, quantity, amount, tax_amount,
                                 disposition, unit_cost)
select 'f1000000-0000-4000-8000-000000000001', pr.store_id, pr.id, pr.item_id, pr.variant_id, pr.quantity, pr.line_total,
       pr.tax_amount, case when pr.receipt_seq % 250 = 0 then 'damaged' else 'restock' end, i.unit_cost
from pr join public.order_items i on i.id = pr.item_id;
insert into public.payments (org_id, store_id, kind, return_id, method, amount, created_by, created_at)
select 'f1000000-0000-4000-8000-000000000001', store_id, 'refund', id, 'cash', line_total, created_by, at from pr where line_total > 0;
insert into public.shifts (org_id, store_id, register_id, opened_by, opened_at, status, closed_by, closed_at, opening_cash,
                           expected_cash, counted_cash, z_seq, z_number)
select 'f1000000-0000-4000-8000-000000000001', r.store_id, r.id, 'f0000000-0000-4000-8000-000000000001',
       now() - make_interval(days => d) - interval '10 hours', 'closed', 'f0000000-0000-4000-8000-000000000001',
       now() - make_interval(days => d), 50000, 500000 + d, 500000 + d - (d % 7) * 100, 401 - d, r.code || '-Z' || (401 - d)
from public.registers r cross join generate_series(1, 400) d
where r.org_id = 'f1000000-0000-4000-8000-000000000001';
set local session_replication_role = origin;
analyze public.orders; analyze public.order_items;

select (select count(*) from public.orders where org_id = 'f1000000-0000-4000-8000-000000000001') as orders,
       (select count(*) from public.order_items where org_id = 'f1000000-0000-4000-8000-000000000001') as lines,
       (select count(*) from public.returns where org_id = 'f1000000-0000-4000-8000-000000000001') as returns;

\timing on
\echo '-- rebuild the rollups from the raw rows'
select private.rebuild_report_rollups('f1000000-0000-4000-8000-000000000001');
\timing off
select (select count(*) from private.rpt_sales_hourly where org_id = 'f1000000-0000-4000-8000-000000000001') as hourly_rows,
       (select count(*) from private.rpt_items_daily where org_id = 'f1000000-0000-4000-8000-000000000001') as item_rows,
       (select count(*) from private.rpt_customers_daily where org_id = 'f1000000-0000-4000-8000-000000000001') as customer_rows;

-- Sanity: rollups = raw rows (whole history, all branches).
select (select sum(total) from public.orders where org_id = 'f1000000-0000-4000-8000-000000000001')
       = (select sum(total) from private.rpt_sales_hourly where org_id = 'f1000000-0000-4000-8000-000000000001') as totals_match,
       (select sum(line_total) from public.order_items where org_id = 'f1000000-0000-4000-8000-000000000001')
       = (select sum(revenue) from private.rpt_items_daily where org_id = 'f1000000-0000-4000-8000-000000000001') as lines_match;

commit;

-- A live database is vacuumed and analyzed by autovacuum; do it now.
vacuum analyze public.orders, public.order_items, public.payments, public.returns, public.return_items,
  public.inventory_levels, public.inventory_movements, public.shifts, private.rpt_sales_hourly, private.rpt_items_daily,
  private.rpt_payments_daily, private.rpt_customers_daily;

-- ---------------------------------------------------------------------------
-- Timings, as the owner
-- ---------------------------------------------------------------------------
begin;
create temp table timings (report text, ms numeric) on commit drop;
grant insert, select on timings to authenticated;
select set_config('request.jwt.claims', '{"sub":"f0000000-0000-4000-8000-000000000000","role":"authenticated"}', true);
set local role authenticated;

do $$
declare
  v_org uuid := 'f1000000-0000-4000-8000-000000000001';
  v_store uuid := 'f3000000-0000-4000-8000-000000000002';
  v_reg uuid := 'f4000000-0000-4000-8000-000000000003';
  v_member uuid := 'f2000000-0000-4000-8000-000000000003';
  v_to date := (now() at time zone 'Africa/Cairo')::date;
  v_year date := v_to - 365;
  v_t timestamptz;
  v_case record;
begin
  for v_case in
    select * from (values
      ('dashboard', format('select public.report_dashboard(%L)', v_org)),
      ('sales by day, 365 days, all branches', format('select public.report_sales(%L, %L, %L, null, null, null, ''day'')', v_org, v_year, v_to)),
      ('sales by hour, 365 days', format('select public.report_sales(%L, %L, %L, null, null, null, ''hour'')', v_org, v_year, v_to)),
      ('sales by weekday, 365 days', format('select public.report_sales(%L, %L, %L, null, null, null, ''weekday'')', v_org, v_year, v_to)),
      ('sales, 365 days, one register + cashier', format('select public.report_sales(%L, %L, %L, %L, %L, %L)', v_org, v_year, v_to, v_store, v_reg, v_member)),
      ('products, 365 days', format('select public.report_items(%L, %L, %L, null, null, null, ''product'')', v_org, v_year, v_to)),
      ('variants, 365 days, top 5000', format('select public.report_items(%L, %L, %L, null, null, null, ''variant'', ''net'', 5000)', v_org, v_year, v_to)),
      ('categories, 365 days', format('select public.report_items(%L, %L, %L, null, null, null, ''category'')', v_org, v_year, v_to)),
      ('products, 365 days, one cashier', format('select public.report_items(%L, %L, %L, null, null, %L, ''product'')', v_org, v_year, v_to, v_member)),
      ('returned items, 365 days', format('select public.report_items(%L, %L, %L, null, null, null, ''variant'', ''refund'')', v_org, v_year, v_to)),
      ('cashiers, 365 days', format('select public.report_cashiers(%L, %L, %L)', v_org, v_year, v_to)),
      ('payments, 365 days', format('select public.report_payments(%L, %L, %L)', v_org, v_year, v_to)),
      ('taxes, 365 days', format('select public.report_taxes(%L, %L, %L)', v_org, v_year, v_to)),
      ('customers, 365 days', format('select public.report_customers(%L, %L, %L)', v_org, v_year, v_to)),
      ('stock valuation', format('select public.report_stock(%L)', v_org)),
      ('dead stock, 90 days', format('select public.report_stock(%L, null, ''dead'', 90)', v_org)),
      ('slow movers, 30 days', format('select public.report_stock(%L, null, ''slow'', 30)', v_org)),
      ('stock movements, 365 days', format('select public.report_movements(%L, %L, %L)', v_org, v_year, v_to)),
      ('shifts, 365 days', format('select public.report_shifts(%L, %L, %L)', v_org, v_year, v_to)),
      ('completeness', format('select public.report_completeness(%L, null, %L, %L)', v_org, v_year, v_to))
    ) c (report, sql)
  loop
    v_t := clock_timestamp();
    execute v_case.sql;
    insert into timings values (v_case.report, round(extract(epoch from clock_timestamp() - v_t) * 1000, 1));
  end loop;
end;
$$;

\echo '-- report timings (ms, first run)'
select report, ms, case when ms < 2000 then 'ok' else 'TOO SLOW' end as verdict from timings order by ms desc;
select case when max(ms) < 2000 then 'PASS: every report under 2 s' else 'FAIL: a report took 2 s or more' end as result
from timings;
reset role;
rollback;

-- Removes the scratch org (also left over from an interrupted run). Sales rows can't be deleted normally,
-- so triggers are off for this.
begin;
set local session_replication_role = replica;
do $$
declare
  v_table record;
begin
  for v_table in
    select c.table_schema, c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.column_name = 'org_id' and c.table_schema in ('public', 'private') and t.table_type = 'BASE TABLE'
  loop
    execute format('delete from %I.%I where org_id = %L', v_table.table_schema, v_table.table_name,
                   'f1000000-0000-4000-8000-000000000001');
  end loop;
  delete from public.organizations where id = 'f1000000-0000-4000-8000-000000000001';
  delete from public.profiles where id in (select id from auth.users where email like 'perf%@perf.invalid');
  delete from auth.users where email like 'perf%@perf.invalid';
end;
$$;
commit;
