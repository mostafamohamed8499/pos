-- Phase 6 reports: business-day definitions (same vectors as tests/unit/reports.test.ts), every report total
-- against the raw rows in piasters, rollups kept by triggers = rebuilt from scratch, day cutoff edges (cutoff
-- change, DST), and who may read what.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

-- ===========================================================================
-- Definitions
-- ===========================================================================
select is(private.business_date('2026-06-10 23:59 Africa/Cairo', 4), '2026-06-10'::date, '23:59 is the same day');
select is(private.business_date('2026-06-11 00:00 Africa/Cairo', 4), '2026-06-10'::date, 'midnight is still the day before');
select is(private.business_date('2026-06-11 03:59:59 Africa/Cairo', 4), '2026-06-10'::date, '03:59:59 is still the day before');
select is(private.business_date('2026-06-11 04:00 Africa/Cairo', 4), '2026-06-11'::date, '04:00 starts the next day');
select is(private.business_date('2026-06-11 00:00 Africa/Cairo', 0), '2026-06-11'::date, 'cutoff 0: calendar days');
select is(private.business_date('2026-06-10 22:30+00', 4), '2026-06-10'::date, '22:30 UTC = 01:30 Cairo (summer): day before');
select is(private.business_date('2026-01-10 22:30+00', 0), '2026-01-11'::date, '22:30 UTC = 00:30 Cairo (winter)');
select is(private.business_day_start('2026-06-10', 4), '2026-06-10 04:00 Africa/Cairo'::timestamptz, 'a business day starts at the cutoff');
select is(private.line_cost('unit', 3, 700), 2100::bigint, '3 pieces at 7 EGP');
select is(private.line_cost('weight', 750, 38000), 28500::bigint, '750 g at 380 EGP/kg');
select is(private.line_cost('weight', 1, 500), 1::bigint, '0.5 piaster rounds half up');
select is(private.line_cost('weight', 1, 499), 0::bigint, '0.499 piaster rounds down');
select is(private.line_cost('weight', 333, 1001), 333::bigint, '333.333 piasters');
select is(private.line_cost('unit', 2, null), null::bigint, 'no cost: unknown, not 0');

create function tests.item_of(p_order uuid, p_variant uuid) returns uuid language sql security definer as $$
  select i.id from public.order_items i join public.orders o on o.id = i.order_id
  where o.client_uuid = p_order and i.variant_id = p_variant;
$$;
grant execute on function tests.item_of(uuid, uuid) to authenticated;

-- ===========================================================================
-- Sales on A1/R1 through complete_order: weight, unit, a taxed item without a cost, discounts, split tenders,
-- a customer; then returns (restock and damaged).
-- ===========================================================================
insert into public.products (id, org_id, name_ar, tax_rate_bp) values
  ('ab000000-0000-0000-0000-000000000017', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'شوكولاتة', 1400);
insert into public.product_variants (id, org_id, product_id, sell_by, price, cost, sku) values
  ('a5000000-0000-0000-0000-000000000017', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000017',
   'unit', 1140, null, 'CHOC');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select lives_ok($$ select public.complete_order(tests.sale('c7100000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":750,"unit_price":48000,"tax_rate_bp":0},
      {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000,"tax_rate_bp":0}]', 39000,
    '[{"method":"card","amount":20000},{"method":"cash","amount":19000}]', 'a0000000-0000-0000-0000-0000000000a3',
    '{"customer_id":"acc00000-0000-0000-0000-000000000001"}')) $$, 'sale 1: weight + unit, split tender, customer');
select lives_ok($$ select public.complete_order(tests.sale('c7100000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000017","quantity":2,"unit_price":1140,"tax_rate_bp":1400}]', 2280,
    '[{"method":"instapay","amount":2280}]', 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'sale 2: taxed item without a cost');
select tests.login_as('11111111-1111-1111-1111-111111111111');
select lives_ok($$ select public.complete_order(tests.sale('c7100000-0000-4000-8000-000000000003', 3,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":5,"unit_price":1000,"tax_rate_bp":0,
       "discount":{"kind":"percent","value":1000}},
      {"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":333,"unit_price":48000,"tax_rate_bp":0}]', 19484,
    '[{"method":"cash","amount":19484}]', 'a0000000-0000-0000-0000-0000000000a1',
    '{"order_discount":{"kind":"amount","value":1000}}')) $$, 'sale 3 by the owner: line + order discount');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select lives_ok($$ select public.complete_return(tests.ret('c7200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c7100000-0000-4000-8000-000000000001',
    jsonb_build_array(
      jsonb_build_object('order_item_id', tests.item_of('c7100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001'),
                         'quantity', 250, 'disposition', 'restock'),
      jsonb_build_object('order_item_id', tests.item_of('c7100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000002'),
                         'quantity', 1, 'disposition', 'damaged')),
    13000, '[{"method":"card","amount":13000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('refund', tests.approval('refund',
      'c7200000-0000-4000-8000-000000000001', 13000, 'a0000000-0000-0000-0000-0000000000a4', 'original'))))) $$,
  'return: 250 g restocked + 1 piece damaged');
select tests.logout();

-- Raw truth (as postgres), per business date of the till time, cutoff of the store.
create temp table raw_orders as
  select o.*, private.business_date(coalesce(o.client_created_at, o.completed_at, o.created_at), s.day_cutoff_hour) as bdate
  from public.orders o join public.stores s on s.id = o.store_id
  where o.org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and o.status = 'completed';
create temp table raw_returns as
  select r.*, private.business_date(coalesce(r.client_created_at, r.created_at), s.day_cutoff_hour) as bdate
  from public.returns r join public.stores s on s.id = r.store_id
  where r.org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.status = 'completed';
create temp table rng as select min(bdate) as f, max(bdate) as t
  from (select bdate from raw_orders union all select bdate from raw_returns) x;
grant select on raw_orders, raw_returns, rng to authenticated;

create function tests.sales(p_store uuid default null, p_member uuid default null) returns jsonb language sql as $$
  select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', (select f from rng), (select t from rng), p_store,
                             null, p_member, 'day') -> 'totals';
$$;
grant execute on function tests.sales(uuid, uuid) to authenticated;

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((tests.sales() ->> 'orders')::bigint, (select count(*) from raw_orders), 'orders = raw count');
select is((tests.sales() ->> 'total')::bigint, (select sum(total)::bigint from raw_orders), 'sales total = Σ orders.total');
select is((tests.sales() ->> 'subtotal')::bigint, (select sum(subtotal)::bigint from raw_orders), 'subtotal');
select is((tests.sales() ->> 'discount_total')::bigint, (select sum(discount_total)::bigint from raw_orders), 'discounts');
select is((tests.sales() ->> 'order_discount')::bigint, (select sum(order_discount_amount)::bigint from raw_orders), 'order discounts');
select is((tests.sales() ->> 'discounted_orders')::bigint, (select count(*) from raw_orders where discount_total > 0), 'discounted orders');
select is((tests.sales() ->> 'tax_total')::bigint, (select sum(tax_total)::bigint from raw_orders), 'tax = Σ orders.tax_total');
select is((tests.sales() ->> 'tax_total')::bigint, 280::bigint, '14% included in 22.80 EGP is 2.80 EGP');
select is((tests.sales() ->> 'lines')::bigint,
  (select count(*) from public.order_items i join raw_orders o on o.id = i.order_id), 'lines');
select is((tests.sales() ->> 'cost')::bigint,
  (select sum(coalesce(private.line_cost(i.sell_by, i.quantity, i.unit_cost), 0))::bigint
   from public.order_items i join raw_orders o on o.id = i.order_id), 'cost = Σ line cost at time of sale');
select is((tests.sales() ->> 'cost_missing_lines')::bigint, 2::bigint, 'lines without a cost are counted (chocolate, fixture line)');
select is((tests.sales() ->> 'cost_missing_revenue')::bigint, 2280::bigint + 12000, 'with their revenue');
select is((tests.sales() ->> 'returns')::bigint, (select count(*) from raw_returns), 'returns');
select is((tests.sales() ->> 'refund_total')::bigint, (select sum(total)::bigint from raw_returns), 'refunds = Σ returns.total');
select is((tests.sales() ->> 'refund_tax')::bigint, (select sum(tax_total)::bigint from raw_returns), 'refund tax');
select is((tests.sales() ->> 'returned_cost')::bigint,
  (select sum(coalesce(private.line_cost(coalesce(ri.sell_by, oi.sell_by, v.sell_by), ri.quantity, ri.unit_cost), 0))::bigint
   from public.return_items ri join raw_returns r on r.id = ri.return_id
   join public.product_variants v on v.id = ri.variant_id
   left join public.order_items oi on oi.id = ri.order_item_id
   where ri.disposition = 'restock'), 'returned cost: restocked lines only');
select is((select ri.unit_cost from public.return_items ri join public.returns r on r.id = ri.return_id
           where r.client_uuid = 'c7200000-0000-4000-8000-000000000001' and ri.variant_id = 'a5000000-0000-0000-0000-000000000001'),
  38000::bigint, 'the return keeps the sold line''s cost');

-- By day: the rows add up to the totals.
select is((select sum((r ->> 'total')::bigint)::bigint from jsonb_array_elements(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng), null, null, null, 'day') -> 'rows') r),
  (select sum(total)::bigint from raw_orders), 'days add up');
select is((select sum((r ->> 'total')::bigint)::bigint from jsonb_array_elements(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng), null, null, null, 'hour') -> 'rows') r),
  (select sum(total)::bigint from raw_orders), 'hours add up');
select is((select sum((r ->> 'orders')::bigint)::bigint from jsonb_array_elements(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng), null, null, null, 'weekday') -> 'rows') r),
  (select count(*) from raw_orders), 'weekdays add up');

-- Items: per variant against the raw lines.
create temp table it as select r from jsonb_array_elements(public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  (select f from rng), (select t from rng), null, null, null, 'variant') -> 'rows') r;
select is((select (r ->> 'grams')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000001'),
  (select sum(i.quantity)::bigint from public.order_items i join raw_orders o on o.id = i.order_id
   where i.variant_id = 'a5000000-0000-0000-0000-000000000001'), 'almonds: grams sold');
select is((select (r ->> 'units')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'),
  (select sum(i.quantity)::bigint from public.order_items i join raw_orders o on o.id = i.order_id
   where i.variant_id = 'a5000000-0000-0000-0000-000000000002'), 'pepsi: pieces sold');
select is((select (r ->> 'revenue')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'),
  (select sum(i.line_total)::bigint from public.order_items i join raw_orders o on o.id = i.order_id
   where i.variant_id = 'a5000000-0000-0000-0000-000000000002'), 'pepsi: revenue after discounts');
select is((select (r ->> 'returned_units')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'),
  1::bigint, 'pepsi: one returned');
select is((select (r ->> 'returned_cost')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'),
  0::bigint, 'a damaged return gives no cost back');
select is((select (r ->> 'returned_cost')::bigint from it where r ->> 'id' = 'a5000000-0000-0000-0000-000000000001'),
  9500::bigint, '250 g restocked at 380 EGP/kg');
select is((public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', (select f from rng), (select t from rng),
    null, null, null, 'category') -> 'totals' ->> 'revenue')::bigint,
  (select sum(i.line_total)::bigint from public.order_items i join raw_orders o on o.id = i.order_id),
  'category totals = Σ line totals');
select is((public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', (select f from rng), (select t from rng),
    null, null, null, 'product', 'net', 1) -> 'totals' ->> 'cost')::bigint,
  (tests.sales() ->> 'cost')::bigint, 'totals cover every row, not just the top N');

-- Payments by method against the raw payments.
select is((select sum((r ->> 'amount')::bigint)::bigint from jsonb_array_elements(public.report_payments('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'kind' = 'sale'),
  (select sum(p.amount)::bigint from public.payments p join raw_orders o on o.id = p.order_id), 'sale payments');
select is((select (r ->> 'amount')::bigint from jsonb_array_elements(public.report_payments('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'kind' = 'sale' and r ->> 'method' = 'instapay'),
  2280::bigint, 'instapay');
select is((select sum((r ->> 'amount')::bigint)::bigint from jsonb_array_elements(public.report_payments('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'kind' = 'refund'),
  (select sum(p.amount)::bigint from public.payments p join raw_returns r on r.id = p.return_id), 'refund payments');

-- Taxes, cashiers, customers.
select is((select (r ->> 'tax')::bigint from jsonb_array_elements(public.report_taxes('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where (r ->> 'tax_rate_bp')::integer = 1400), 280::bigint, 'tax at 14%');
select is((select sum((r ->> 'total')::bigint)::bigint from jsonb_array_elements(public.report_cashiers('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r), (select sum(total)::bigint from raw_orders), 'cashiers add up');
select is((select (r ->> 'total')::bigint from jsonb_array_elements(public.report_cashiers('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'member_id' = 'a0000000-0000-0000-0000-0000000000a1'),
  19484::bigint, 'the owner''s own sale');
select is((tests.sales(null, 'a0000000-0000-0000-0000-0000000000a3') ->> 'total')::bigint,
  (select sum(total)::bigint from raw_orders o where o.created_by = '33333333-3333-3333-3333-333333333333'),
  'cashier filter');
select is((select (r ->> 'total')::bigint from jsonb_array_elements(public.report_customers('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'customer_id' = 'acc00000-0000-0000-0000-000000000001'),
  (select sum(total)::bigint from raw_orders where customer_id = 'acc00000-0000-0000-0000-000000000001'), 'customer spend');
select is((select (r ->> 'refund_total')::bigint from jsonb_array_elements(public.report_customers('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'customer_id' = 'acc00000-0000-0000-0000-000000000001'),
  (select sum(r.total)::bigint from raw_returns r join public.orders o on o.id = r.order_id
   where o.customer_id = 'acc00000-0000-0000-0000-000000000001'), 'customer refunds');

-- Stock and shifts.
select is((public.report_stock('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001') -> 'totals' ->> 'value')::bigint,
  (select sum(private.line_cost(v.sell_by, l.on_hand, v.cost))::bigint from public.inventory_levels l
   join public.product_variants v on v.id = l.variant_id
   where l.store_id = 'a1000000-0000-0000-0000-000000000001' and l.on_hand > 0 and v.cost is not null),
  'stock value at cost');
select is((public.report_stock('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'dead')
           -> 'totals' ->> 'missing_cost')::integer, 0, 'the cost-less chocolate is not in stock (sold below zero), so no valued row lacks a cost');
select ok((public.report_shifts('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', (select f from rng) - 1, (select t from rng) + 1)
           -> 'totals' ->> 'shifts')::integer >= 1, 'shifts listed');
select tests.logout();

-- ===========================================================================
-- Rollups kept by triggers = rollups rebuilt from the raw rows
-- ===========================================================================
create temp table before_h as select * from private.rpt_sales_hourly where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
create temp table before_i as select * from private.rpt_items_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
create temp table before_p as select * from private.rpt_payments_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
create temp table before_c as select * from private.rpt_customers_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select private.rebuild_report_rollups('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
select set_eq($$ select * from private.rpt_sales_hourly where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from before_h $$, 'hourly rollup: triggers = rebuild');
select set_eq($$ select * from private.rpt_items_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from before_i $$, 'items rollup: triggers = rebuild');
select set_eq($$ select * from private.rpt_payments_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from before_p $$, 'payments rollup: triggers = rebuild');
select set_eq($$ select * from private.rpt_customers_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from before_c $$, 'customers rollup: triggers = rebuild');

-- A void moves the numbers (the rollups of that day are recomputed).
update public.orders set status = 'voided', voided_at = now(), voided_by = '11111111-1111-1111-1111-111111111111'
where client_uuid = 'c7100000-0000-4000-8000-000000000002';
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((tests.sales() ->> 'total')::bigint, (select sum(total)::bigint from raw_orders) - 2280, 'a voided sale leaves the totals');
select is((tests.sales() ->> 'tax_total')::bigint, 0::bigint, 'with its tax');
select is((select (r ->> 'amount')::bigint from jsonb_array_elements(public.report_payments('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'method' = 'instapay'), null::bigint, 'and its payment');
select tests.logout();
create temp table void_h as select * from private.rpt_sales_hourly where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select private.rebuild_report_rollups('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
select set_eq($$ select * from private.rpt_sales_hourly where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from void_h $$, 'after a void: triggers = rebuild');

-- A payment fixed as postgres (method) moves to its new method; still = rebuild.
update public.payments set method = 'wallet'
where order_id = (select id from public.orders where client_uuid = 'c7100000-0000-4000-8000-000000000003');
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((select (r ->> 'amount')::bigint from jsonb_array_elements(public.report_payments('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng)) -> 'rows') r where r ->> 'method' = 'wallet'), 19484::bigint,
  'a corrected payment method is reported under its new method');
-- Damaged returns: pieces and grams apart.
select is((select (r ->> 'damaged_units')::bigint from jsonb_array_elements(public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng), null, null, null, 'variant') -> 'rows') r
    where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'), 1::bigint, 'one damaged piece');
select is((select (r ->> 'damaged_grams')::bigint from jsonb_array_elements(public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select f from rng), (select t from rng), null, null, null, 'variant') -> 'rows') r
    where r ->> 'id' = 'a5000000-0000-0000-0000-000000000002'), 0::bigint, 'and no damaged grams');
-- An empty range sums to null in SQL (the app turns it into zeros).
select is(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '2020-01-01', '2020-01-02') -> 'rows', '[]'::jsonb,
  'an empty range has no rows');
-- Dashboard: today's sums for A1 against the raw rows (store A1 only: the manager's view, same as the owner's for A1).
select is((public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001')
           -> 'kpis' -> 'today' ->> 'total')::bigint,
  (select coalesce(sum(o.total), 0)::bigint from public.orders o join public.stores s on s.id = o.store_id
   where o.store_id = 'a1000000-0000-0000-0000-000000000001' and o.status = 'completed'
     and private.business_date(coalesce(o.client_created_at, o.completed_at, o.created_at), s.day_cutoff_hour)
         = private.business_date(now(), s.day_cutoff_hour)),
  'dashboard: today''s sales = raw rows of today''s business day');
select is((select sum((h ->> 'today')::bigint)::bigint from jsonb_array_elements(public.report_dashboard(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001') -> 'hourly') h),
  (public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001')
   -> 'kpis' -> 'today' ->> 'total')::bigint, 'dashboard: the hours add up to today');
select is((public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001')
           -> 'by_store' -> 0 ->> 'total')::bigint,
  (public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001')
   -> 'kpis' -> 'today' ->> 'total')::bigint, 'dashboard: the branch row = today');
select tests.logout();
create temp table pay_p as select * from private.rpt_payments_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select private.rebuild_report_rollups('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
select set_eq($$ select * from private.rpt_payments_daily where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
              $$ select * from pay_p $$, 'after a payment fix: triggers = rebuild');
select ok(not has_function_privilege('authenticated', 'private.rpt_apply_orders(uuid[])', 'execute'),
  'the rollup writers can''t be called by users');

-- ===========================================================================
-- Day cutoff edges (A2, raw rows at chosen till times)
-- ===========================================================================
create function tests.a2_order(p_receipt text, p_at timestamptz, p_total bigint) returns void language sql as $$
  insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, status, subtotal, total,
                             paid_total, created_by, client_created_at, completed_at)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002',
          'a2e00000-0000-0000-0000-000000000002', gen_random_uuid(), p_receipt, 'completed', p_total, p_total, p_total,
          '11111111-1111-1111-1111-111111111111', p_at, now());
$$;
select tests.a2_order('E-1', '2026-06-10 23:59 Africa/Cairo', 100);
select tests.a2_order('E-2', '2026-06-11 00:00 Africa/Cairo', 200);
select tests.a2_order('E-3', '2026-06-11 03:59:59 Africa/Cairo', 400);
select tests.a2_order('E-4', '2026-06-11 04:00 Africa/Cairo', 800);
select tests.a2_order('E-5', '2026-06-11 04:01 Africa/Cairo', 1600);
-- Egypt leaves summer time on 2026-10-29 at 24:00 (back to 23:00): two different instants at local 23:30.
select tests.a2_order('E-6', '2026-10-29 23:30+03', 3200);
select tests.a2_order('E-7', '2026-10-29 23:30+02', 6400);

create function tests.a2_days(p_from date, p_to date) returns jsonb language sql as $$
  select coalesce(jsonb_object_agg(r ->> 'key', (r ->> 'total')::bigint), '{}')
  from jsonb_array_elements(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', p_from, p_to,
                                               'a2000000-0000-0000-0000-000000000002', null, null, 'day') -> 'rows') r;
$$;
grant execute on function tests.a2_days(date, date) to authenticated;

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.a2_days('2026-06-09', '2026-06-12'), '{"2026-06-10": 700, "2026-06-11": 2400}'::jsonb,
  'cutoff 4: 23:59, 00:00 and 03:59 belong to the 10th; 04:00 and 04:01 to the 11th');
select is(tests.a2_days('2026-06-11', '2026-06-11'), '{"2026-06-11": 2400}'::jsonb, 'a one-day range');
select is(tests.a2_days('2026-10-29', '2026-10-29'), '{"2026-10-29": 9600}'::jsonb, 'both 23:30s on the DST day');
select is((select (r ->> 'orders')::integer from jsonb_array_elements(public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '2026-10-29', '2026-10-29', 'a2000000-0000-0000-0000-000000000002', null, null, 'hour') -> 'rows') r
    where r ->> 'key' = '23'), 2, 'in the same local hour');
select lives_ok($$ select public.set_store_day_cutoff('a2000000-0000-0000-0000-000000000002', 0) $$, 'the owner sets cutoff 0');
select is(tests.a2_days('2026-06-09', '2026-06-12'), '{"2026-06-10": 100, "2026-06-11": 3000}'::jsonb,
  'cutoff 0: history moves to calendar days at once');
select lives_ok($$ select public.set_store_day_cutoff('a2000000-0000-0000-0000-000000000002', 6) $$, 'cutoff 6');
select is(tests.a2_days('2026-06-09', '2026-06-12'), '{"2026-06-10": 3100}'::jsonb, 'cutoff 6: everything before 06:00 is the 10th');
select is(tests.hint_of($$ select public.set_store_day_cutoff('a2000000-0000-0000-0000-000000000002', 7) $$),
  'invalid_cutoff', 'cutoff 7 is refused');
select is(tests.hint_of($$ select public.set_store_day_cutoff('a2000000-0000-0000-0000-000000000002', -1) $$),
  'invalid_cutoff', 'cutoff -1 is refused');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '2026-01-01', '2027-01-03') $$),
  'invalid_range', 'more than 366 days is refused');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '2026-02-01', '2026-01-01') $$),
  'invalid_range', 'a reversed range is refused');
select tests.logout();
select is((select count(*) from public.audit_log where entity = 'stores' and entity_id = 'a2000000-0000-0000-0000-000000000002'
           and action = 'update'), 2::bigint, 'cutoff changes are audited');

-- ===========================================================================
-- Who may read what
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date) $$),
  'not_allowed', 'a cashier sees no reports');
select is(tests.hint_of($$ select public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$),
  'not_allowed', 'nor the dashboard');
select is(tests.hint_of($$ select public.report_stock('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$), 'not_allowed', 'nor stock');
select is(tests.hint_of($$ select public.report_completeness('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$), 'not_allowed', 'nor sync gaps');
select is(tests.hint_of($$ select public.set_store_day_cutoff('a1000000-0000-0000-0000-000000000001', 3) $$),
  'not_allowed', 'nor sets the cutoff');
select throws_ok($$ select count(*) from private.rpt_sales_hourly $$, '42501', null, 'rollups are not readable');

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is((tests.sales() ->> 'total')::bigint,
  (select sum(total)::bigint from raw_orders where store_id = 'a1000000-0000-0000-0000-000000000001') - 2280,
  'a manager''s org-wide report covers only their branch');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date,
    'a2000000-0000-0000-0000-000000000002') $$), 'not_allowed', 'a manager asking for another branch is refused');
select is(tests.hint_of($$ select public.report_items('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date,
    'a2000000-0000-0000-0000-000000000002') $$), 'not_allowed', 'every report');
select is(tests.hint_of($$ select public.report_movements('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date,
    'a2000000-0000-0000-0000-000000000002') $$), 'not_allowed', 'movements too');
select is(jsonb_array_length(public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') -> 'stores'), 1,
  'the manager''s dashboard has one store');
select lives_ok($$ select public.set_store_day_cutoff('a1000000-0000-0000-0000-000000000001', 4) $$,
  'a manager sets their branch''s cutoff');
select is(tests.hint_of($$ select public.set_store_day_cutoff('a2000000-0000-0000-0000-000000000002', 4) $$),
  'not_allowed', 'not another branch''s');

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date) $$),
  'not_allowed', 'another org''s owner is refused');
select is(tests.hint_of($$ select public.report_shifts('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date) $$),
  'not_allowed', 'shift history too');

select tests.login_as('55555555-5555-5555-5555-555555555555', 'aal2');
select is(tests.hint_of($$ select public.report_sales('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', current_date, current_date) $$),
  'not_allowed', 'super admins don''t read shop reports');
select tests.logout();

-- A paired till (device member, role cashier) is refused like a cashier.
insert into auth.users (id, email, aud, role) values
  ('88888888-8888-8888-8888-888888888888', 'device@devices.invalid', 'authenticated', 'authenticated');
insert into public.org_members (id, org_id, user_id, role, kind, login) values
  ('a0000000-0000-0000-0000-0000000000a8', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '88888888-8888-8888-8888-888888888888',
   'cashier', 'device', 'device');
insert into public.member_stores (member_id, store_id, org_id) values
  ('a0000000-0000-0000-0000-0000000000a8', 'a1000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
select tests.login_as('88888888-8888-8888-8888-888888888888');
select is(tests.hint_of($$ select public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$),
  'not_allowed', 'a till device is refused');
select tests.logout();

select ok(not has_function_privilege('anon', 'public.report_sales(uuid, date, date, uuid, uuid, uuid, text)', 'execute'),
  'anon can''t run reports');
select ok(not has_function_privilege('anon', 'public.report_dashboard(uuid, uuid)', 'execute'), 'nor the dashboard');

-- ===========================================================================
-- Completeness: pending rows on a till, refused sales not settled
-- ===========================================================================
update public.register_devices set pending_count = 3, oldest_pending_at = now() - interval '1 hour'
where register_id = 'a1e00000-0000-0000-0000-000000000001';
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(jsonb_array_length(public.report_completeness('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') -> 'pending'), 1,
  'a till holding unsynced rows is reported');
select is((public.report_completeness('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') ->> 'failures')::integer, 1,
  'an unsettled refused sale is reported');
select is(jsonb_array_length(public.report_completeness('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null,
    current_date - 400, current_date - 399) -> 'pending'), 0, 'a range ending before the oldest pending row is complete');
select tests.logout();

select * from finish();
rollback;
