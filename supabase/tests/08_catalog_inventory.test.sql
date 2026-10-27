-- Phase 2: barcodes, search, stock adjustments, history, category ordering, import, storage.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- ===========================================================================
-- Barcodes
-- ===========================================================================
select is(private.ean13_check_digit('290000000007'), '0', 'EAN-13 check digit (known value)');
select is(private.ean13_check_digit('400638133393'), '1', 'EAN-13 check digit (real-world 4006381333931)');

select matches((select barcode from public.product_variants where id = 'a5000000-0000-0000-0000-000000000001'),
  '^29[0-9]{11}$', 'variant without barcode gets an internal EAN-13');

insert into public.product_variants (id, org_id, product_id, sell_by, price, barcode) values
  ('a5000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'unit', 100, '6224000000011');
select is((select barcode from public.product_variants where id = 'a5000000-0000-0000-0000-000000000002'),
  '6224000000011', 'a provided barcode is kept');

-- A hand-typed code that collides with the next generated one is skipped.
insert into public.product_variants (org_id, product_id, sell_by, price, barcode)
select 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'unit', 100,
       '29' || lpad(next_value::text, 10, '0') || private.ean13_check_digit('29' || lpad(next_value::text, 10, '0'))
from public.org_barcode_counters where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
insert into public.product_variants (id, org_id, product_id, sell_by, price) values
  ('a5000000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'unit', 100);
select is((select count(*) from public.product_variants where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
           group by barcode order by count(*) desc limit 1), 1::bigint, 'generated barcodes never duplicate existing ones');

select is((select count(*) from (
  select substr(barcode, 1, 12) as b, substr(barcode, 13) as c from public.product_variants where barcode like '29%') x
  where private.ean13_check_digit(b) <> c), 0::bigint, 'every generated barcode has a valid check digit');

-- Each org has its own sequence.
select isnt((select next_value from public.org_barcode_counters where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
            (select next_value from public.org_barcode_counters where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
            'barcode sequences are per org');

-- ===========================================================================
-- Search
-- ===========================================================================
update public.products set name_ar = 'لوز أمريكي', name_en = 'American almonds' where id = 'ab000000-0000-0000-0000-000000000001';
update public.product_variants set sku = 'ALM-US', low_stock_threshold = 12000 where id = 'a5000000-0000-0000-0000-000000000001';

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', 'امريكي')), 1::bigint,
  'search ignores hamza differences (امريكي finds أمريكي)');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', 'AMERICAN')), 1::bigint,
  'search is case-insensitive in English');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', 'alm-us')), 1::bigint,
  'search finds SKU');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', '6224000000011')), 1::bigint,
  'search finds barcode');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', '100%')), 0::bigint,
  'LIKE wildcards in the query are escaped');
select is((select stock_status from public.search_products('a1000000-0000-0000-0000-000000000001', 'ALM-US')), 'out',
  'product status is its worst variant (sibling variants have no stock)');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001', null, null, 'attention')), 1::bigint,
  'attention filter returns low/out products');
select is((select stock_status from public.search_inventory('a1000000-0000-0000-0000-000000000001', 'ALM-US')), 'low',
  'variant status uses its threshold (10 kg on hand, 12 kg threshold)');
select is((select count(*) from public.search_inventory('a1000000-0000-0000-0000-000000000001', '6224000000011')), 1::bigint,
  'scanning a barcode returns only that variant, not its siblings');
select is((select on_hand from public.search_inventory('a2000000-0000-0000-0000-000000000002', 'ALM-US')), 0::bigint,
  'inventory search is per branch');
select tests.logout();

-- Org B never sees org A products, whatever the query.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from public.search_products('a1000000-0000-0000-0000-000000000001')
           where id = 'ab000000-0000-0000-0000-000000000001'), 0::bigint,
  'org B passing an org A store id still gets no org A products');
select is((select coalesce(sum((v ->> 'on_hand')::bigint), 0)::bigint from public.search_products('a1000000-0000-0000-0000-000000000001') p,
           jsonb_array_elements(p.variants) v), 0::bigint,
  'org B passing an org A store id sees no org A stock levels');
select is((select count(*) from public.search_products('b1000000-0000-0000-0000-000000000001', 'لوز')), 0::bigint,
  'org B search never returns org A products');
select is((select count(*) from public.search_inventory('a1000000-0000-0000-0000-000000000001')
           where product_id = 'ab000000-0000-0000-0000-000000000001' or on_hand <> 0), 0::bigint,
  'org B cannot read org A inventory through search');
select is((select count(*) from public.catalog_conflicts('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', array['ALM-US'], array['6224000000011'])), 0::bigint,
  'conflict lookup never reveals org A SKUs/barcodes');
select tests.logout();

-- Cashier: branch A1 levels only.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((select on_hand from public.search_inventory('a1000000-0000-0000-0000-000000000001', 'ALM-US')), 10000::bigint,
  'cashier sees their branch stock');
select tests.logout();

-- ===========================================================================
-- adjust_stock
-- ===========================================================================
select tests.login_as('44444444-4444-4444-4444-444444444444'); -- manager, A1

select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'received', 5250, 38000, 'Supplier X') $$,
  $$ values (5250::bigint, 15250::bigint) $$, 'received adds stock');
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'damaged', 250) $$,
  $$ values (-250::bigint, 15000::bigint) $$, 'damaged removes stock');
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'count', 14100) $$,
  $$ values (-900::bigint, 14100::bigint) $$, 'stock count writes the difference from the current balance');
select results_eq($$ select movement_id is null, qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'count', 14100) $$,
  $$ values (true, 0::bigint, 14100::bigint) $$, 'a count equal to the balance records nothing');
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'correction', -100) $$,
  $$ values (-100::bigint, 14000::bigint) $$, 'correction applies a signed delta');
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000003', 'count', 7) $$,
  $$ values (7::bigint, 7::bigint) $$, 'count on a variant with no level row starts from zero');

-- Idempotency
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'received', 1000, null, null, 'c0000000-0000-0000-0000-000000000001') $$,
  $$ values (1000::bigint, 15000::bigint) $$, 'first submission applies');
select results_eq($$ select qty_delta, on_hand from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
    'a5000000-0000-0000-0000-000000000001', 'received', 1000, null, null, 'c0000000-0000-0000-0000-000000000001') $$,
  $$ values (1000::bigint, 15000::bigint) $$, 'retry with the same client_uuid does not double stock');

-- Validation
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'received', 0) $$, '22023', null, 'received quantity must be positive');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'damaged', -5) $$, '22023', null, 'damaged quantity must be positive');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'count', -1) $$, '22023', null, 'count cannot be negative');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'sale', 1) $$, '22023', null, 'sale is not a manual reason');

-- Permissions
select throws_ok($$ select * from public.adjust_stock('a2000000-0000-0000-0000-000000000002',
  'a5000000-0000-0000-0000-000000000001', 'received', 1) $$, '42501', null, 'manager cannot adjust another branch');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'b5000000-0000-0000-0000-000000000001', 'received', 1) $$, 'P0002', null, 'cannot adjust another org''s variant');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'received', 1) $$, '42501', null, 'cashier cannot adjust stock');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'received', 1) $$, '42501', null, 'other org cannot adjust stock');
select tests.logout();

-- Ledger integrity + history
select is((select on_hand from public.inventory_levels where store_id = 'a1000000-0000-0000-0000-000000000001'
           and variant_id = 'a5000000-0000-0000-0000-000000000001'),
          (select sum(qty_delta)::bigint from public.inventory_movements where store_id = 'a1000000-0000-0000-0000-000000000001'
           and variant_id = 'a5000000-0000-0000-0000-000000000001'),
  'cached level equals the ledger sum after adjustments');
select results_eq($$ select reason_code, type::text, created_by from public.inventory_movements
  where variant_id = 'a5000000-0000-0000-0000-000000000001' and reason_code is not null order by seq $$,
  $$ values ('received', 'purchase', '44444444-4444-4444-4444-444444444444'::uuid),
            ('damaged', 'waste', '44444444-4444-4444-4444-444444444444'::uuid),
            ('count', 'adjustment', '44444444-4444-4444-4444-444444444444'::uuid),
            ('correction', 'adjustment', '44444444-4444-4444-4444-444444444444'::uuid),
            ('received', 'purchase', '44444444-4444-4444-4444-444444444444'::uuid) $$,
  'each reason maps to its movement type and records the user');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select results_eq($$ select qty_delta, balance_after, actor_name from public.variant_movements(
    'a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 2) $$,
  $$ values (1000::bigint, 15000::bigint, 'Manager A'::text), (-100::bigint, 14000::bigint, 'Manager A'::text) $$,
  'history is newest first with running balance and user name (cashier can read)');
select is((select total_count from public.variant_movements('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 1) limit 1), 6::bigint, 'history reports total count');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from public.variant_movements('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001')), 0::bigint, 'other org sees no history');
select tests.logout();

-- ===========================================================================
-- reorder_categories
-- ===========================================================================
insert into public.categories (id, org_id, name_ar, sort_order) values
  ('ac000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'توابل', 1);

select tests.login_as('44444444-4444-4444-4444-444444444444');
select lives_ok($$ select public.reorder_categories(array['ac000000-0000-0000-0000-000000000002',
  'ac000000-0000-0000-0000-000000000001']::uuid[]) $$, 'manager can reorder categories');
select results_eq($$ select id from public.categories order by sort_order $$,
  $$ values ('ac000000-0000-0000-0000-000000000002'::uuid), ('ac000000-0000-0000-0000-000000000001'::uuid) $$,
  'new order saved');
select throws_ok($$ select public.reorder_categories(array['ac000000-0000-0000-0000-000000000001',
  'bc000000-0000-0000-0000-000000000001']::uuid[]) $$, null, null, 'cannot mix in another org''s category');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select public.reorder_categories(array['ac000000-0000-0000-0000-000000000001']::uuid[]) $$,
  '42501', null, 'cashier cannot reorder categories');
select tests.logout();

-- ===========================================================================
-- import_products
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');

select is(public.import_products('a1000000-0000-0000-0000-000000000001', $$[
  {"row": 2, "name_ar": "كاجو", "name_en": "Cashews", "category": "مكسرات", "sell_by": "weight",
   "price_per_kg": 62000, "cost": 50000, "sku": "CSH", "low_stock": 2000, "stock": 18000},
  {"row": 3, "name_ar": "بن يمني", "variant_ar": "فاتح", "category": "Coffee", "sell_by": "weight",
   "price_per_kg": 70000, "sku": "YEM-L", "stock": 5000},
  {"row": 4, "name_ar": "بن يمني", "variant_ar": "غامق", "category": "Coffee", "sell_by": "weight",
   "price_per_kg": 72000, "sku": "YEM-D"},
  {"row": 5, "name_ar": "لوز أمريكي", "category": "مكسرات", "sell_by": "weight",
   "price_per_kg": 50000, "sku": "ALM-US", "stock": 99999},
  {"row": 6, "name_ar": "مياه", "sell_by": "unit", "price": 700, "barcode": "6224000000028", "active": false}
]$$::jsonb),
  '{"created_products": 3, "created_variants": 4, "updated_variants": 1, "created_categories": 1, "stock_movements": 2}'::jsonb,
  'import creates, groups variants, updates by SKU and reports counts');

select results_eq($$ select p.name_ar, count(v.id) from public.products p join public.product_variants v on v.product_id = p.id
  where p.name_ar = 'بن يمني' group by p.name_ar $$, $$ values ('بن يمني'::text, 2::bigint) $$,
  'rows sharing name + category with variant names become one product');
select is((select c.name_ar from public.products p join public.categories c on c.id = p.category_id where p.name_ar = 'كاجو'),
  'مكسرات', 'existing category matched by Arabic name');
select is((select price_per_kg from public.product_variants where sku = 'ALM-US'), 50000::bigint, 'existing SKU updated');
select is((select on_hand from public.inventory_levels l join public.product_variants v on v.id = l.variant_id
           where v.sku = 'ALM-US' and l.store_id = 'a1000000-0000-0000-0000-000000000001'), 15000::bigint,
  'import never adds stock to an existing product');
select is((select on_hand from public.inventory_levels l join public.product_variants v on v.id = l.variant_id
           where v.sku = 'CSH' and l.store_id = 'a1000000-0000-0000-0000-000000000001'), 18000::bigint,
  'new product gets opening stock in the chosen branch');
select is((select reason_code from public.inventory_movements m join public.product_variants v on v.id = m.variant_id
           where v.sku = 'CSH'), 'import', 'import stock is tagged in the ledger');
select matches((select barcode from public.product_variants where sku = 'YEM-D'), '^29', 'imported row without barcode gets one');
select is((select p.is_active from public.products p join public.product_variants v on v.product_id = p.id
           where v.barcode = '6224000000028'), false, 'active=false imports archived');

-- Without a SKU, an existing barcode identifies the variant (export → import round-trip).
select is(public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "مياه طبيعية", "sell_by": "unit", "price": 800, "barcode": "6224000000028", "stock": 50}]'::jsonb)
  ->> 'updated_variants', '1', 'row without SKU updates the variant that owns its barcode');
select is((select p.name_ar from public.products p join public.product_variants v on v.product_id = p.id
           where v.barcode = '6224000000028'), 'مياه طبيعية', 'matched product renamed');
select is((select count(*) from public.product_variants where barcode = '6224000000028'), 1::bigint,
  'no duplicate created on re-import');

-- Atomic: one bad row rolls back everything.
select throws_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
  {"row": 2, "name_ar": "منتج جديد", "sell_by": "unit", "price": 100, "sku": "NEW-1"},
  {"row": 3, "name_ar": "مكرر", "sell_by": "unit", "price": 100, "sku": "NEW-2", "barcode": "6224000000011"}
]'::jsonb) $$, '23505', null, 'a new SKU with an existing barcode aborts the whole import');
select is((select count(*) from public.product_variants where sku = 'NEW-1'), 0::bigint, 'nothing from the failed import was kept');

select throws_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
  {"row": 2, "name_ar": "x", "sell_by": "weight", "price": 100}]'::jsonb) $$,
  '23514', null, 'weight row without price_per_kg is rejected by the database too');
select tests.logout();

-- Permissions
select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "x", "sell_by": "unit", "price": 1}]'::jsonb) $$, '42501', null, 'cashier cannot import');
select tests.logout();

select tests.login_as('44444444-4444-4444-4444-444444444444');
select throws_ok($$ select public.import_products('a2000000-0000-0000-0000-000000000002',
  '[{"row": 2, "name_ar": "x", "sell_by": "unit", "price": 1}]'::jsonb) $$, '42501', null,
  'manager cannot import stock into a branch they don''t manage');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "x", "sell_by": "unit", "price": 1}]'::jsonb) $$, '42501', null, 'other org cannot import into org A');
-- Importing "ALM-US" in org B creates org B's own product; it never touches org A's SKU.
select is(public.import_products('b1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "لوز", "category": "مكسرات", "sell_by": "weight", "price_per_kg": 1, "sku": "ALM-US"}]'::jsonb)
  ->> 'created_variants', '1', 'same SKU in another org is a new product');
select tests.logout();
select is((select price_per_kg from public.product_variants where sku = 'ALM-US' and org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  50000::bigint, 'org A product untouched by org B import');
select is((select count(*) from public.categories where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' and name_ar = 'مكسرات'),
  1::bigint, 'org B import created its own category instead of using org A''s');

-- ===========================================================================
-- Storage policies (product-images bucket)
-- ===========================================================================
select tests.login_as('44444444-4444-4444-4444-444444444444');
select lives_ok($$ insert into storage.objects (bucket_id, name, owner_id)
  values ('product-images', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/ab000000-0000-0000-0000-000000000001/a.webp',
          '44444444-4444-4444-4444-444444444444') $$, 'manager can upload into their org folder');
select throws_ok($$ insert into storage.objects (bucket_id, name, owner_id)
  values ('product-images', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/x/a.webp', '44444444-4444-4444-4444-444444444444') $$,
  '42501', null, 'manager cannot upload into another org folder');
select throws_ok($$ insert into storage.objects (bucket_id, name, owner_id)
  values ('product-images', 'not-an-org/a.webp', '44444444-4444-4444-4444-444444444444') $$,
  '42501', null, 'uploads outside an org folder are rejected');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ insert into storage.objects (bucket_id, name, owner_id)
  values ('product-images', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/x/b.webp', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot upload images');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from storage.objects where bucket_id = 'product-images'
  and name like 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%'), 0::bigint, 'other org cannot list org A images');
select tests.logout();

-- ===========================================================================
-- save_product
-- ===========================================================================
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.save_product('ab000000-0000-0000-0000-0000000000f1', jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'فستق', 'category_id', 'ac000000-0000-0000-0000-000000000001'),
  '[{"sell_by": "weight", "price_per_kg": 95000, "sku": "PIS-1", "low_stock_threshold": 2000},
    {"name_ar": "عبوة", "sell_by": "unit", "price": 2500, "sku": "PIS-PK"}]'::jsonb),
  'ab000000-0000-0000-0000-0000000000f1'::uuid, 'manager creates a product with a client-chosen id');
select is((select count(*) from public.product_variants where product_id = 'ab000000-0000-0000-0000-0000000000f1'), 2::bigint,
  'both variants created');

select lives_ok($$ select public.save_product('ab000000-0000-0000-0000-0000000000f1', jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'فستق حلبي'),
  jsonb_build_array(jsonb_build_object('id', (select id from public.product_variants where sku = 'PIS-1'),
    'sell_by', 'weight', 'price_per_kg', 99000, 'sku', 'PIS-1', 'is_active', false))) $$,
  'update renames product and edits/archives a variant');
select results_eq($$ select price_per_kg, is_active from public.product_variants where sku = 'PIS-1' $$,
  $$ values (99000::bigint, false) $$, 'variant updated');
select is((select count(*) from public.product_variants where sku = 'PIS-PK'), 1::bigint, 'omitted variant is kept, never deleted');

select throws_ok($$ select public.save_product('ab000000-0000-0000-0000-0000000000f2', jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'جديد'),
  '[{"sell_by": "unit", "price": 100, "sku": "NEW-OK"}, {"sell_by": "unit", "price": 100, "sku": "PIS-PK"}]'::jsonb) $$,
  '23505', null, 'duplicate SKU in the second variant fails the whole save');
select is((select count(*) from public.products where id = 'ab000000-0000-0000-0000-0000000000f2'), 0::bigint,
  'no half-created product left behind');
select throws_ok($$ select public.save_product('ab000000-0000-0000-0000-0000000000f1', jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'x'),
  '[{"id": "b5000000-0000-0000-0000-000000000001", "sell_by": "unit", "price": 1}]'::jsonb) $$,
  'P0002', null, 'cannot edit a variant through another product');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ select public.save_product(gen_random_uuid(), jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'x'), '[{"sell_by": "unit", "price": 1}]'::jsonb) $$,
  '42501', null, 'cashier cannot create products');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.save_product('ab000000-0000-0000-0000-0000000000f1', jsonb_build_object(
    'org_id', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'name_ar', 'hijack'), '[{"sell_by": "unit", "price": 1}]'::jsonb) $$,
  '23505', null, 'other org cannot take over an org A product id');
select tests.logout();
select is((select name_ar from public.products where id = 'ab000000-0000-0000-0000-0000000000f1'), 'فستق حلبي',
  'org A product untouched');

-- ===========================================================================
-- Review regressions (Phase 2 security + code review)
-- ===========================================================================

-- sell_by is fixed once a variant has stock history (12 pieces must never become 12 g).
select tests.login_as('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select public.save_product('ab000000-0000-0000-0000-000000000001', jsonb_build_object(
    'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'name_ar', 'لوز أمريكي'),
  '[{"id": "a5000000-0000-0000-0000-000000000001", "sell_by": "unit", "price": 100}]'::jsonb) $$,
  'P0001', null, 'save_product refuses unit<->weight change on a stocked variant');
select throws_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "لوز أمريكي", "sell_by": "unit", "price": 100, "sku": "ALM-US"}]'::jsonb) $$,
  'P0001', null, 'import refuses unit<->weight change on a stocked variant');

-- Re-import with active=no archives only that variant, never the whole product.
select is(public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "لوز أمريكي", "sell_by": "weight", "price_per_kg": 50000, "sku": "ALM-US", "active": false}]'::jsonb)
  ->> 'updated_variants', '1', 'update row with active=no applied');
select results_eq($$ select p.is_active, v.is_active from public.products p join public.product_variants v on v.product_id = p.id
  where v.sku = 'ALM-US' $$, $$ values (true, false) $$, 'variant archived, product still active');

-- A new variant row joins an existing product with the same name + category.
select is(public.import_products('a1000000-0000-0000-0000-000000000001',
  '[{"row": 2, "name_ar": "كاجو", "variant_ar": "عبوة كيلو", "category": "مكسرات", "sell_by": "unit", "price": 60000, "sku": "CSH-1KG"}]'::jsonb)
  ->> 'created_products', '0', 'no duplicate product for a new variant of an existing one');
select is((select count(*) from public.product_variants v join public.products p on p.id = v.product_id
           where p.name_ar = 'كاجو' and p.org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 2::bigint,
  'variant added to the existing product');
select tests.logout();

-- Import movements carry a reason code, not hard-coded English text.
select is((select count(*) from public.inventory_movements where reason_code = 'import' and reason is not null), 0::bigint,
  'import movements have no hard-coded note');

-- adjust_stock: inactive branch / non-tracked variant / cross-tenant idempotency key.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select lives_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 'received', 1, null, null, 'c0000000-0000-0000-0000-0000000000aa') $$,
  'org A uses an idempotency key');
update public.product_variants set track_inventory = false where id = 'a5000000-0000-0000-0000-000000000003';
select throws_ok($$ select * from public.adjust_stock('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000003', 'received', 1) $$, 'P0002', null, 'non-tracked variants cannot be adjusted');
update public.stores set is_active = false where id = 'a2000000-0000-0000-0000-000000000002';
select throws_ok($$ select * from public.adjust_stock('a2000000-0000-0000-0000-000000000002',
  'a5000000-0000-0000-0000-000000000001', 'received', 1) $$, '42501', null, 'inactive branches cannot be adjusted');
update public.stores set is_active = true where id = 'a2000000-0000-0000-0000-000000000002';
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select * from public.adjust_stock('b1000000-0000-0000-0000-000000000001',
  'b5000000-0000-0000-0000-000000000001', 'received', 1, null, null, 'c0000000-0000-0000-0000-0000000000aa') $$,
  '23505', 'duplicate key value violates unique constraint "inventory_movements_client_uuid_key"',
  'org B reusing org A''s key gets a plain unique error, never org A''s data or a tenant-specific message');
select tests.logout();

-- Branch scope: manager A has A1 only.
-- Seed A2 stock directly (as postgres), then check a manager without A2 sees none of it.
insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002', 'a5000000-0000-0000-0000-000000000001', 7000, 'purchase', '11111111-1111-1111-1111-111111111111');
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is((select count(*) from public.variant_movements('a2000000-0000-0000-0000-000000000002',
  'a5000000-0000-0000-0000-000000000001')), 0::bigint, 'manager sees no history for a branch they don''t manage');
select is((select coalesce(sum(on_hand), 0)::bigint from public.search_inventory('a2000000-0000-0000-0000-000000000002')), 0::bigint,
  'manager sees no stock for a branch they don''t manage');
select tests.logout();

-- History keyset pagination.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((select count(*) from public.variant_movements('a1000000-0000-0000-0000-000000000001',
  'a5000000-0000-0000-0000-000000000001', 50,
  (select min(seq) + 1 from public.inventory_movements where variant_id = 'a5000000-0000-0000-0000-000000000001'
     and store_id = 'a1000000-0000-0000-0000-000000000001'))), 1::bigint,
  'p_before_seq returns only older movements');

-- search_text is derived; it can't be forged.
update public.products set search_text = 'forged' where id = 'ab000000-0000-0000-0000-000000000001';
select isnt((select search_text from public.products where id = 'ab000000-0000-0000-0000-000000000001'), 'forged',
  'search_text is recomputed on write');

-- image_path must be this product's own folder.
select throws_ok($$ update public.products set image_path =
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/ab000000-0000-0000-0000-000000000001/../../x.webp'
  where id = 'ab000000-0000-0000-0000-000000000001' $$, '23514', null, 'image_path with .. is rejected');
select throws_ok($$ update public.products set image_path =
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/ab000000-0000-0000-0000-0000000000f1/0a0a0a0a-0000-0000-0000-000000000000.webp'
  where id = 'ab000000-0000-0000-0000-000000000001' $$, '23514', null, 'image_path must be in this product''s folder');
select lives_ok($$ update public.products set image_path =
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/ab000000-0000-0000-0000-000000000001/0a0a0a0a-0000-0000-0000-000000000000.webp'
  where id = 'ab000000-0000-0000-0000-000000000001' $$, 'a well-formed image_path is accepted');
select tests.logout();

-- Storage: update/delete/list scope.
insert into storage.objects (bucket_id, name, owner_id) values
  ('product-images', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/ab000000-0000-0000-0000-000000000001/keep.webp', '11111111-1111-1111-1111-111111111111');
select tests.login_as('22222222-2222-2222-2222-222222222222');
select results_eq($$ with u as (update storage.objects set metadata = '{}'::jsonb
  where name like 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'other org cannot update org A image objects');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select results_eq($$ with u as (update storage.objects set metadata = '{}'::jsonb
  where name like 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'cashier cannot update image objects');
select cmp_ok((select count(*) from storage.objects where name like 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%'), '>', 0::bigint,
  'cashier can list their org''s images');
select tests.logout();
-- (Direct SQL DELETE on storage.objects is blocked for everyone by storage.protect_delete;
--  deletes go through the Storage API, which applies the same policies tested above.)

-- Derived-column changes don't spam the audit log.
select is((select count(*) from public.audit_log a where a.entity = 'products' and a.action = 'update'
           and (a.old_data - 'updated_at') = (a.new_data - 'updated_at')), 0::bigint,
  'no empty audit entries from search_text refreshes');

select * from finish();
rollback;
