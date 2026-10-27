-- Inventory ledger drives cached levels; sales history and ledgers are never deleted or rewritten.
begin;
\ir fixtures/tenants.psql
select no_plan();

select is((select on_hand from public.inventory_levels
           where store_id = 'a1000000-0000-0000-0000-000000000001' and variant_id = 'a5000000-0000-0000-0000-000000000001'),
  10000::bigint, 'opening movement created the level (10 kg in grams)');

select tests.login_as('11111111-1111-1111-1111-111111111111');
insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 2500, 'purchase', '11111111-1111-1111-1111-111111111111'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', -750, 'waste', '11111111-1111-1111-1111-111111111111');

select is((select on_hand from public.inventory_levels
           where store_id = 'a1000000-0000-0000-0000-000000000001' and variant_id = 'a5000000-0000-0000-0000-000000000001'),
  11750::bigint, 'levels follow the ledger');

select is((select sum(qty_delta) from public.inventory_movements
           where store_id = 'a1000000-0000-0000-0000-000000000001' and variant_id = 'a5000000-0000-0000-0000-000000000001'),
  11750::numeric, 'cached level equals the ledger sum');

insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002', 'a5000000-0000-0000-0000-000000000001', -300, 'adjustment', '11111111-1111-1111-1111-111111111111');
select is((select on_hand from public.inventory_levels
           where store_id = 'a2000000-0000-0000-0000-000000000002' and variant_id = 'a5000000-0000-0000-0000-000000000001'),
  -300::bigint, 'negative stock is allowed and tracked per branch');

select results_eq($$ with u as (update public.inventory_levels set on_hand = 1 returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'owners cannot overwrite cached levels');
select throws_ok($$ insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  values ('a2000000-0000-0000-0000-000000000002', 'a5000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 5) $$,
  '42501', null, 'owners cannot insert cached levels');

select tests.logout();

-- Even privileged connections can't rewrite history.
select throws_ok($$ update public.inventory_movements set qty_delta = 1 $$, 'P0001', null, 'movements are immutable');
select throws_ok($$ delete from public.inventory_movements $$, 'P0001', null, 'movements cannot be deleted');
select throws_ok($$ delete from public.orders $$, 'P0001', null, 'orders cannot be deleted');
select throws_ok($$ delete from public.order_items $$, 'P0001', null, 'order items cannot be deleted');
select throws_ok($$ delete from public.payments $$, 'P0001', null, 'payments cannot be deleted');
select throws_ok($$ delete from public.returns $$, 'P0001', null, 'returns cannot be deleted');
select throws_ok($$ delete from public.return_items $$, 'P0001', null, 'return items cannot be deleted');
select throws_ok($$ delete from public.shifts $$, 'P0001', null, 'shifts cannot be deleted');
select throws_ok($$ update public.audit_log set action = 'x' $$, 'P0001', null, 'audit log is immutable');
select throws_ok($$ delete from public.audit_log $$, 'P0001', null, 'audit log cannot be deleted');

-- Voiding is the supported way to cancel a sale, and it is audited.
update public.orders
  set status = 'voided', voided_at = now(), voided_by = '11111111-1111-1111-1111-111111111111', void_reason = 'test'
  where id = 'a0d00000-0000-0000-0000-000000000001';
select is((select count(*) from public.audit_log
           where entity = 'orders' and entity_id = 'a0d00000-0000-0000-0000-000000000001' and action = 'update'),
  1::bigint, 'order void recorded in the audit log');
select results_eq($$ select old_data ->> 'status', new_data ->> 'status' from public.audit_log
  where entity = 'orders' and entity_id = 'a0d00000-0000-0000-0000-000000000001' $$,
  $$ values ('completed', 'voided') $$, 'audit captures old and new values');

select is((select count(*) from public.audit_log where entity = 'stores' and action = 'insert'
           and org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 2::bigint, 'store creation is audited');

-- updated_at triggers
select tests.login_as('11111111-1111-1111-1111-111111111111');
update public.products set name_en = 'Almonds', updated_at = '2000-01-01' where id = 'ab000000-0000-0000-0000-000000000001';
select cmp_ok((select updated_at from public.products where id = 'ab000000-0000-0000-0000-000000000001'),
  '>', '2001-01-01'::timestamptz, 'updated_at is maintained by trigger');
select tests.logout();

select * from finish();
rollback;
