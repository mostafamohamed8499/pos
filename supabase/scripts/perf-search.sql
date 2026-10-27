-- Search performance check: 10,000 extra products (12,000 variants) in the demo org,
-- timed as the demo owner. Everything is rolled back.
-- Run: docker exec -i supabase_db_pos psql -U postgres < supabase/scripts/perf-search.sql
begin;
\timing off
insert into public.products (id, org_id, category_id, name_ar, name_en)
select gen_random_uuid(), 'd1000000-0000-4000-8000-000000000001',
       (select id from public.categories where org_id = 'd1000000-0000-4000-8000-000000000001' order by random() limit 1),
       (array['لوز','كاجو','فستق','بن','شاي','كمون','كركم','زبيب','تمر','عسل'])[1 + i % 10] || ' صنف ' || i,
       'Item ' || i
from generate_series(1, 10000) i;

insert into public.product_variants (org_id, product_id, sell_by, price, price_per_kg, sku, low_stock_threshold)
select p.org_id, p.id, case when n % 2 = 0 then 'weight'::public.sell_by else 'unit'::public.sell_by end,
       case when n % 2 = 1 then 1000 + n end, case when n % 2 = 0 then 30000 + n end,
       'PERF-' || n || '-' || v, 500
from (select p.*, row_number() over () as n from public.products p where p.name_en like 'Item %') p
cross join generate_series(1, case when p.n % 5 = 0 then 2 else 1 end) v;

insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
select org_id, 'd3000000-0000-4000-8000-000000000001', id, (random() * 2000)::int + 1, 'opening',
       'd0000000-0000-4000-8000-000000000001'
from public.product_variants where sku like 'PERF-%' and random() < 0.9;
analyze public.products; analyze public.product_variants; analyze public.inventory_levels;

select count(*) as products from public.products;
select count(*) as variants from public.product_variants;

select set_config('request.jwt.claims', '{"sub":"d0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
set local role authenticated;
\timing on
\echo '-- first page, no filter'
select count(*) from public.search_products('d3000000-0000-4000-8000-000000000001');
\echo '-- Arabic text query'
select count(*) from public.search_products('d3000000-0000-4000-8000-000000000001', 'كاجو صنف 12');
\echo '-- low/out filter (needs stock for every product)'
select count(*) from public.search_products('d3000000-0000-4000-8000-000000000001', null, null, 'attention');
\echo '-- inventory, attention'
select count(*) from public.search_inventory('d3000000-0000-4000-8000-000000000001', null, null, 'attention');
\echo '-- inventory, exact SKU (scanner)'
select count(*) from public.search_inventory('d3000000-0000-4000-8000-000000000001', 'PERF-777-1');
\echo '-- page 100'
select count(*) from public.search_products('d3000000-0000-4000-8000-000000000001', null, null, 'all', 'active', 50, 4950);
rollback;
