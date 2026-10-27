-- In-org tampering: moving rows across tenants/branches, member injection, and
-- cashiers rewriting shifts/orders. Regression tests for the Phase 1 security review.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- Tries `update <table> set <col> = <target>` on rows currently matching <from>.
-- Returns 'blocked' if it errors or touches no rows, 'moved' otherwise.
create function tests.try_rewrite(p_table text, p_col text, p_from uuid, p_to uuid) returns text
language plpgsql as $$
declare n bigint;
begin
  execute format(
    'with u as (update public.%1$I set %2$I = $2 where %2$I = $1 returning 1) select count(*) from u',
    p_table, p_col) into n using p_from, p_to;
  return case when n = 0 then 'blocked' else 'moved' end;
exception when others then
  return 'blocked';
end;
$$;
grant execute on function tests.try_rewrite(text, text, uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Owner A cannot push any of their rows into org B, or between their own branches.
-- ---------------------------------------------------------------------------
select tests.login_as('11111111-1111-1111-1111-111111111111');

select is(tests.try_rewrite(t, 'org_id', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
          'blocked', format('owner A cannot move %s rows into org B', t))
from tests.tenant_tables() t where t <> 'organizations';

select is(tests.try_rewrite(c.table_name, 'store_id', 'a1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000002'),
          'blocked', format('owner A cannot move %s rows between branches', c.table_name))
from information_schema.columns c
where c.table_schema = 'public' and c.column_name = 'store_id'
  and c.table_name in (select tests.tenant_tables());

-- The exact exploit from the review: create a store, then re-home it into org B.
insert into public.stores (id, org_id, name, code)
  values ('a3000000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Trojan', 'TROJ');
select throws_ok($$ update public.stores set org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  where id = 'a3000000-0000-0000-0000-000000000003' $$,
  'P0001', null, 'a freshly created store cannot be planted in org B');

-- Member injection
select throws_ok($$ insert into public.org_members (org_id, user_id, role)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'owner') $$,
  '42501', null, 'owner cannot add an arbitrary user to their org');
select is(tests.try_rewrite('org_members', 'user_id', '33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222'),
          'blocked', 'owner cannot re-point a membership to another user');
select is(tests.try_rewrite('orders', 'created_by', '33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111'),
          'blocked', 'order authorship cannot be rewritten');

select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from public.stores where name = 'Trojan'), 0::bigint, 'owner B never sees the planted store');
select is((select count(*) from public.organizations), 1::bigint, 'owner B still belongs only to org B');
select tests.logout();

-- ---------------------------------------------------------------------------
-- Cashier A: shifts
-- ---------------------------------------------------------------------------
select tests.login_as('33333333-3333-3333-3333-333333333333');

select throws_ok($$ update public.shifts set expected_cash = 500
  where id = 'a5f00000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'cashier cannot set expected cash');
select throws_ok($$ update public.shifts set opening_cash = 0
  where id = 'a5f00000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'cashier cannot change opening cash');
select throws_ok($$ update public.shifts set status = 'closed', closed_at = now(), counted_cash = 500,
  closed_by = '11111111-1111-1111-1111-111111111111' where id = 'a5f00000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'cashier cannot close a shift in someone else''s name');
select lives_ok($$ update public.shifts set status = 'closed', closed_at = now(), counted_cash = 50000,
  closed_by = '33333333-3333-3333-3333-333333333333' where id = 'a5f00000-0000-0000-0000-000000000001' $$,
  'cashier can close their own shift with their count');
select results_eq($$ with u as (update public.shifts set status = 'open', closed_at = null, closed_by = null, counted_cash = null
  where id = 'a5f00000-0000-0000-0000-000000000001' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'cashier cannot reopen or edit a closed shift');

-- ---------------------------------------------------------------------------
-- Cashier A: orders, lines, payments
-- ---------------------------------------------------------------------------
select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, status,
    completed_at, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001',
          gen_random_uuid(), 'A1-R1-90', 'completed', now(), '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot insert an already-completed order');
select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, status,
    voided_at, voided_by, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001',
          gen_random_uuid(), 'A1-R1-91', 'voided', now(), '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot insert a voided order');

-- A completed order (the fixture's) is closed for writes.
select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'x', 'weight', 1, 1, 1) $$,
  '42501', null, 'cashier cannot add lines to a completed order');
select throws_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000001', 'cash', 99999, '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'cashier cannot add payments to a completed order');

-- An open order that belongs to someone else is also off limits.
select tests.logout();
insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, created_by) values
  ('a0d00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
   'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'A1-R1-50', '44444444-4444-4444-4444-444444444444');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000002', 'a5000000-0000-0000-0000-000000000001', 'x', 'weight', 1, 1, 1) $$,
  '42501', null, 'cashier cannot add lines to another user''s open order');

-- Their own open order works end to end.
insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, created_by) values
  ('a0d00000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
   'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'A1-R1-51', '33333333-3333-3333-3333-333333333333');
select lives_ok($$ insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price, line_total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a0d00000-0000-0000-0000-000000000003', 'a5000000-0000-0000-0000-000000000001', 'لوز', 'weight', 250, 48000, 12000) $$,
  'cashier can add lines to their own open order');
select lives_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000003', 'cash', 12000, '33333333-3333-3333-3333-333333333333') $$,
  'cashier can take payment on their own open order');
select tests.logout();

-- Managers can still work on any open order in their branch.
select tests.login_as('44444444-4444-4444-4444-444444444444');
select lives_ok($$ insert into public.payments (org_id, store_id, kind, order_id, method, amount, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'sale',
          'a0d00000-0000-0000-0000-000000000003', 'card', 100, '44444444-4444-4444-4444-444444444444') $$,
  'manager can take payment on a cashier''s open order');
select tests.logout();

-- Even privileged connections can't re-home rows.
select throws_ok($$ update public.products set org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  where id = 'ab000000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'service-level updates cannot change org_id either');

select * from finish();
rollback;
