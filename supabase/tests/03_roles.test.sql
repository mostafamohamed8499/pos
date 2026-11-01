-- Role and branch permissions inside one org.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- ---------------------------------------------------------------------------
-- Cashier A (branch A1 only)
-- ---------------------------------------------------------------------------
select tests.login_as('33333333-3333-3333-3333-333333333333');

select results_eq($$ select id from public.stores order by id $$,
  $$ values ('a1000000-0000-0000-0000-000000000001'::uuid) $$,
  'cashier sees only their assigned branch');

select is((select count(*) from public.orders where store_id = 'a2000000-0000-0000-0000-000000000002'), 0::bigint,
  'cashier cannot read orders of another branch');

select lives_ok($$ insert into public.customers (org_id, name, phone)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Walk-in', '01000000002') $$,
  'cashier can add a customer');

select throws_ok($$ insert into public.orders (id, org_id, store_id, register_id, shift_id, client_uuid, receipt_number, created_by)
  values ('a0d00000-0000-0000-0000-0000000000c1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', 'a5f00000-0000-0000-0000-000000000001',
          gen_random_uuid(), 'A1-R1-2', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot insert orders directly (complete_order only)');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002',
          'a2e00000-0000-0000-0000-000000000002', gen_random_uuid(), 'A2-R1-1', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot create an order in another branch');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'A1-R1-3', '11111111-1111-1111-1111-111111111111') $$,
  '42501', null, 'cashier cannot create an order on behalf of someone else');

select throws_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000001', 'instapay', 100, '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot insert payments directly (complete_order only)');

select is(tests.update_count('orders', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot edit orders');
select is(tests.update_count('products', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot edit products');
select is(tests.update_count('stores', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot edit stores');
select is(tests.visible_count('audit_log', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot read the audit log');

select throws_ok($$ insert into public.products (org_id, name_ar) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x') $$,
  '42501', null, 'cashier cannot create products');
select throws_ok($$ insert into public.org_members (org_id, user_id, role)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '66666666-6666-6666-6666-666666666666', 'manager') $$,
  '42501', null, 'cashier cannot add members');
select throws_ok($$ insert into public.returns (org_id, store_id, order_id, client_uuid, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', gen_random_uuid(), '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot create returns');
select throws_ok($$ insert into public.payments (org_id, store_id, kind, return_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'refund',
          'a7e00000-0000-0000-0000-000000000001', 'cash', 100, '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot issue refunds');
select throws_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a5000000-0000-0000-0000-000000000001', 100, 'purchase', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot adjust stock');

select tests.logout();

-- ---------------------------------------------------------------------------
-- Manager A (branch A1 only)
-- ---------------------------------------------------------------------------
select tests.login_as('44444444-4444-4444-4444-444444444444');

select lives_ok($$ insert into public.products (org_id, name_ar) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'كاجو') $$,
  'manager can create products');

select results_eq($$ with u as (update public.stores set phone = '0222222222'
  where id = 'a1000000-0000-0000-0000-000000000001' returning 1) select count(*) from u $$,
  $$ values (1::bigint) $$, 'manager can edit their branch');

select results_eq($$ with u as (update public.stores set phone = '0233333333'
  where id = 'a2000000-0000-0000-0000-000000000002' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'manager cannot edit another branch');

select lives_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a5000000-0000-0000-0000-000000000001', 5000, 'purchase', '44444444-4444-4444-4444-444444444444') $$,
  'manager can receive stock in their branch');

select throws_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a5000000-0000-0000-0000-000000000001', -5000, 'sale', '44444444-4444-4444-4444-444444444444') $$,
  '42501', null, 'sale movements cannot be written directly (only via sales RPC)');

select throws_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002',
          'a5000000-0000-0000-0000-000000000001', 5000, 'purchase', '44444444-4444-4444-4444-444444444444') $$,
  '42501', null, 'manager cannot move stock in another branch');

select throws_ok($$ insert into public.returns (org_id, store_id, order_id, client_uuid, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', gen_random_uuid(), '44444444-4444-4444-4444-444444444444') $$,
  '42501', null, 'even a manager cannot insert returns directly (complete_return only)');

select throws_ok($$ insert into public.org_members (org_id, user_id, role)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '66666666-6666-6666-6666-666666666666', 'cashier') $$,
  '42501', null, 'manager cannot add members');

select throws_ok($$ insert into public.stores (org_id, name, code) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'A3', 'A3') $$,
  '42501', null, 'manager cannot open new branches');

select cmp_ok(tests.visible_count('audit_log', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
  'manager can read the audit log');

select tests.logout();

-- ---------------------------------------------------------------------------
-- Owner A sees every branch and manages members
-- ---------------------------------------------------------------------------
select tests.login_as('11111111-1111-1111-1111-111111111111');

select is((select count(*) from public.stores), 2::bigint, 'owner sees all branches');
select throws_ok($$ insert into public.org_members (org_id, user_id, role)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '66666666-6666-6666-6666-666666666666', 'cashier') $$,
  '42501', null, 'members are never inserted directly (staff RPCs only)');
select results_eq($$ with u as (update public.org_members set role = 'manager'
  where id = 'a0000000-0000-0000-0000-0000000000a3' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'owner cannot change a role directly (update_staff only)');
select lives_ok($$ select public.update_staff('a0000000-0000-0000-0000-0000000000a3', null, null, 'manager',
  array['a1000000-0000-0000-0000-000000000001']::uuid[]) $$, 'owner can change a member''s role through update_staff');
select is((select role::text from public.org_members where id = 'a0000000-0000-0000-0000-0000000000a3'), 'manager',
  'the role changed');
select throws_ok($$ select public.update_staff('a0000000-0000-0000-0000-0000000000a1', null, null, 'manager',
  array['a1000000-0000-0000-0000-000000000001']::uuid[]) $$,
  '42501', null, 'an owner cannot demote themself (the last owner stays)');

select tests.logout();

-- A disabled member loses access immediately.
update public.org_members set status = 'disabled' where id = 'a0000000-0000-0000-0000-0000000000a3';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((select count(*) from public.orders), 0::bigint, 'disabled member sees no orders');
select tests.logout();

select * from finish();
rollback;
