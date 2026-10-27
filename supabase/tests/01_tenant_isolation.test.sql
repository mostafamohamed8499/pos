-- A user in org B can neither read nor write org A's data, on every tenant table.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- Sanity: fixtures really contain org A rows for every table (as postgres).
select cmp_ok(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
              format('fixture: org A has %s rows', t))
from tests.tenant_tables() t;

-- Positive control: org A's owner sees their own rows.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select cmp_ok(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
              format('owner A can read own %s', t))
from tests.tenant_tables() t;
select tests.logout();

-- ---------------------------------------------------------------------------
-- As owner B
-- ---------------------------------------------------------------------------
select tests.login_as('22222222-2222-2222-2222-222222222222');

select is(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
          format('owner B cannot read org A %s', t))
from tests.tenant_tables() t;

select is(tests.update_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
          format('owner B cannot update org A %s', t))
from tests.tenant_tables() t;

select is(tests.delete_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
          format('owner B cannot delete org A %s', t))
from tests.tenant_tables() t;

select is_empty(
  $$ select id from public.profiles where id in ('11111111-1111-1111-1111-111111111111',
     '33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444') $$,
  'owner B cannot read org A members'' profiles'
);

-- Inserts carrying org A's ids are rejected by RLS (42501).
select throws_ok($$ insert into public.org_members (org_id, user_id, role)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'owner') $$,
  '42501', null, 'owner B cannot add themself to org A');

select throws_ok($$ insert into public.member_stores (member_id, store_id, org_id)
  values ('a0000000-0000-0000-0000-0000000000a3', 'a2000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  '42501', null, 'owner B cannot grant branch access in org A');

select throws_ok($$ insert into public.stores (org_id, name, code)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Hijack', 'HJ') $$,
  '42501', null, 'owner B cannot create a store in org A');

select throws_ok($$ insert into public.registers (org_id, store_id, name, code)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'Hijack', 'HJ') $$,
  '42501', null, 'owner B cannot create a register in org A');

select throws_ok($$ insert into public.categories (org_id, name_ar)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x') $$,
  '42501', null, 'owner B cannot create a category in org A');

select throws_ok($$ insert into public.products (org_id, name_ar)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x') $$,
  '42501', null, 'owner B cannot create a product in org A');

select throws_ok($$ insert into public.product_variants (org_id, product_id, sell_by, price)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000001', 'unit', 100) $$,
  '42501', null, 'owner B cannot create a variant in org A');

select throws_ok($$ insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  values ('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 999) $$,
  '42501', null, 'owner B cannot write org A inventory levels');

select throws_ok($$ insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a5000000-0000-0000-0000-000000000001', -500, 'adjustment', '22222222-2222-2222-2222-222222222222') $$,
  '42501', null, 'owner B cannot move org A stock');

select throws_ok($$ insert into public.customers (org_id, name)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x') $$,
  '42501', null, 'owner B cannot create a customer in org A');

select throws_ok($$ insert into public.shifts (org_id, store_id, register_id, opened_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222') $$,
  '42501', null, 'owner B cannot open a shift in org A');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'X-1', '22222222-2222-2222-2222-222222222222') $$,
  '42501', null, 'owner B cannot create an order in org A');

select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'x', 'weight', 1, 1, 1) $$,
  '42501', null, 'owner B cannot add items to an org A order');

select throws_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000001', 'cash', 1, '22222222-2222-2222-2222-222222222222') $$,
  '42501', null, 'owner B cannot add a payment in org A');

select throws_ok($$ insert into public.returns (org_id, store_id, order_id, client_uuid, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', gen_random_uuid(), '22222222-2222-2222-2222-222222222222') $$,
  '42501', null, 'owner B cannot create a return in org A');

select throws_ok($$ insert into public.return_items (org_id, store_id, return_id, order_item_id, variant_id, quantity, amount)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a7e00000-0000-0000-0000-000000000001',
          'a01e0000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 1, 1) $$,
  '42501', null, 'owner B cannot add return items in org A');

select throws_ok($$ insert into public.subscriptions (org_id, plan_id, status, trial_ends_at)
  select 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', id, 'active', now() from public.plans limit 1 $$,
  '42501', null, 'owner B cannot write org A subscription');

select throws_ok($$ insert into public.audit_log (org_id, action, entity)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'insert', 'fake') $$,
  '42501', null, 'owner B cannot forge org A audit entries');

select throws_ok($$ insert into public.organizations (name, slug) values ('x', 'x-forged-org') $$,
  '42501', null, 'organizations cannot be inserted directly');

-- Owner B can still work with their own org (the policies are not simply "deny all").
select is(tests.visible_count('orders', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 1::bigint,
          'owner B can read own orders');
select lives_ok($$ insert into public.customers (org_id, name)
  values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'New B customer') $$,
  'owner B can create a customer in own org');

select tests.logout();

-- org A data is untouched.
select cmp_ok(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
              format('org A %s still intact', t))
from tests.tenant_tables() t;

-- ---------------------------------------------------------------------------
-- A signed-up user with no org sees nothing tenant-scoped.
-- ---------------------------------------------------------------------------
select tests.login_as('66666666-6666-6666-6666-666666666666');
select is(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
          + tests.visible_count(t, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 0::bigint,
          format('outsider sees no %s', t))
from tests.tenant_tables() t;
select tests.logout();

-- ---------------------------------------------------------------------------
-- Anonymous requests can't read anything.
-- ---------------------------------------------------------------------------
set local role anon;
select throws_ok('select count(*) from public.organizations', '42501', null, 'anon cannot query organizations');
select throws_ok('select count(*) from public.orders', '42501', null, 'anon cannot query orders');
select throws_ok('select count(*) from public.plans', '42501', null, 'anon cannot query plans');
reset role;

select * from finish();
rollback;
