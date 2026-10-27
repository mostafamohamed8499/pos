-- Composite foreign keys keep rows inside one org/branch, even for privileged writes
-- that bypass RLS (service role, security definer functions, bugs).
begin;
\ir fixtures/tenants.psql
select no_plan();

-- Run as postgres: RLS is bypassed, only constraints protect us.
select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', 'b5000000-0000-0000-0000-000000000001', 'x', 'unit', 1, 1, 1) $$,
  '23503', null, 'cannot attach an org B line to an org A order');

select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', 'b5000000-0000-0000-0000-000000000001', 'x', 'unit', 1, 1, 1) $$,
  '23503', null, 'cannot sell an org B variant on an org A order');

select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002',
          'a0d00000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'x', 'weight', 1, 1, 1) $$,
  '23503', null, 'order line branch must match the order branch');

select throws_ok($$ insert into public.registers (org_id, store_id, name, code)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'b1000000-0000-0000-0000-000000000001', 'x', 'X1') $$,
  '23503', null, 'cannot put an org A register in an org B store');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a2e00000-0000-0000-0000-000000000002', gen_random_uuid(), 'X-1', '11111111-1111-1111-1111-111111111111') $$,
  '23503', null, 'order register must belong to the order branch');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, customer_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', 'bcc00000-0000-0000-0000-000000000001', gen_random_uuid(), 'X-2',
          '11111111-1111-1111-1111-111111111111') $$,
  '23503', null, 'cannot attach an org B customer to an org A order');

select throws_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000001', 'cash', 1, '22222222-2222-2222-2222-222222222222') $$,
  '23503', null, 'cannot pay an org A order from org B');

select throws_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'b5000000-0000-0000-0000-000000000001', 5, 'purchase') $$,
  '23503', null, 'cannot stock an org B variant in an org A store');

select throws_ok($$ insert into public.member_stores (member_id, store_id, org_id)
  values ('a0000000-0000-0000-0000-0000000000a3', 'b1000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  '23503', null, 'cannot give an org A member access to an org B store');

select throws_ok($$ insert into public.return_items (org_id, store_id, return_id, order_item_id, variant_id, quantity, amount)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a7e00000-0000-0000-0000-000000000001',
          'b01e0000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 1, 1) $$,
  '23503', null, 'cannot return an org B order line through an org A return');

-- Domain checks
select throws_ok($$ insert into public.product_variants (org_id, product_id, sell_by, price)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'weight', 100) $$,
  '23514', null, 'by-weight variant requires price_per_kg');

select throws_ok($$ insert into public.product_variants (org_id, product_id, sell_by, price_per_kg)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'unit', 100) $$,
  '23514', null, 'by-unit variant requires price');

select throws_ok($$ insert into public.payments (org_id, store_id, kind, order_id, return_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'refund',
          'a0d00000-0000-0000-0000-000000000001', null, 'cash', 1, '11111111-1111-1111-1111-111111111111') $$,
  '23514', null, 'refund payment must reference a return, not an order');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  select org_id, store_id, register_id, client_uuid, 'DUP-1', created_by
  from public.orders where id = 'a0d00000-0000-0000-0000-000000000001' $$,
  '23505', null, 'client_uuid is unique (offline sync idempotency)');

select throws_ok($$ insert into public.shifts (org_id, store_id, register_id, opened_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111') $$,
  '23505', null, 'only one open shift per register');

select * from finish();
rollback;
