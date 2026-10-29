-- Phase 4 offline: member keys and proofs, device sales (prices from history, flags, receipt
-- collisions, negative stock), held orders through RPCs, device claims, failures and the pull cursor.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- ---------------------------------------------------------------------------
-- Extra fixtures (as postgres)
-- ---------------------------------------------------------------------------
insert into public.products (id, org_id, category_id, name_ar, name_en) values
  ('ab000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null, 'بيبسي', 'Pepsi'),
  ('ab000000-0000-0000-0000-000000000005', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null, 'قديم', 'Old');
insert into public.product_variants (id, org_id, product_id, sell_by, price, cost, sku, track_inventory, is_active) values
  ('a5000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000002', 'unit', 1000, 700, 'PEPSI', true, true),
  ('a5000000-0000-0000-0000-000000000005', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000005', 'unit', 500, null, 'OLD', true, true);
insert into public.customers (id, org_id, name, is_active) values
  ('acc00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Gone', false);
-- A second register in A1 (its own shift) for the two-registers case.
insert into public.registers (id, org_id, store_id, name, code) values
  ('a1e00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'A1 R2', 'R2');
insert into public.register_devices (register_id, org_id, store_id, device_id, claimed_by) values
  ('a1e00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
   'd0000000-0000-4000-8000-0000000000a2', '33333333-3333-3333-3333-333333333333');
insert into public.shifts (id, org_id, store_id, register_id, opened_by) values
  ('a5f00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
   'a1e00000-0000-0000-0000-000000000002', '33333333-3333-3333-3333-333333333333');

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create function tests.hint_of(p_sql text) returns text language plpgsql as $$
declare
  v_hint text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return coalesce(nullif(v_hint, ''), sqlstate || ': ' || sqlerrm);
end;
$$;

-- HMAC the device computes with a member's key (the fixed test key unless given).
create function tests.sign(p_message text, p_secret text default null) returns text language sql as $$
  select encode(extensions.hmac(convert_to(p_message, 'UTF8'), decode(coalesce(p_secret, tests.test_secret()), 'base64'),
                                'sha256'), 'hex');
$$;

-- The key a member signs with on A1/R1 (as postgres: the table is private). A cashier's own key;
-- an owner/manager's key enrolled on R1 (made here with the test secret when missing).
create function tests.key_of(p_member uuid) returns uuid language plpgsql security definer as $$
declare
  v_member public.org_members%rowtype;
  v_key uuid;
begin
  select * into v_member from public.org_members where id = p_member;
  if v_member.role = 'cashier' then
    return (select key_id from private.member_keys where member_id = p_member and revoked_at is null and register_id is null);
  end if;
  select key_id into v_key from private.member_keys
  where member_id = p_member and revoked_at is null and register_id = 'a1e00000-0000-0000-0000-000000000001';
  if v_key is null then
    insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped, register_id, device_id)
    values (v_member.org_id, p_member, v_member.user_id, v_member.role, decode(tests.test_secret(), 'base64'), '{}',
            'a1e00000-0000-0000-0000-000000000001',
            (select device_id from public.register_devices
             where register_id = 'a1e00000-0000-0000-0000-000000000001' and released_at is null))
    returning key_id into v_key;
  end if;
  return v_key;
end;
$$;

-- A member's own key (set_my_pin), whatever their role.
create function tests.own_key_of(p_member uuid) returns uuid language sql security definer as $$
  select key_id from private.member_keys where member_id = p_member and revoked_at is null and register_id is null;
$$;

-- Offline approvals are capped (20% / 500 EGP by default): lifted here, tested on their own below.
update public.organizations set max_offline_approval_bp = 10000, max_offline_approval_amount = 100000000
where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

-- "Sign this sale as p_member" (key taken now; p_total = the total the signature claims).
-- tests.apply_sign turns it into acting fields over the whole payload, as the till does.
create function tests.acting(p_client uuid, p_member uuid, p_total bigint, p_register uuid default 'a1e00000-0000-0000-0000-000000000001')
returns jsonb language sql as $$
  select jsonb_build_object('sign_as', p_member, 'sign_total', p_total, 'sign_register', p_register,
                            'sign_key_id', tests.key_of(p_member));
$$;

create function tests.apply_sign(p jsonb) returns jsonb language plpgsql as $f$
declare
  v jsonb := p - 'sign_as' - 'sign_total' - 'sign_register' - 'sign_key_id';
begin
  if not p ? 'sign_as' then
    return p;
  end if;
  v := v || jsonb_build_object('acting_member_id', p ->> 'sign_as', 'acting_key_id', p ->> 'sign_key_id');
  if not p ? 'member_proof' then
    v := v || jsonb_build_object('member_proof', tests.sign(format('sale|%s|%s|%s|%s|%s', p ->> 'client_uuid',
      p ->> 'sign_register', p ->> 'sign_as', p ->> 'sign_total', private.sale_digest(v))));
  end if;
  return v;
end;
$f$;

-- A device sale on A1/R1: device_id, receipt_seq, lines carry the tax rate.
create function tests.dsale(p_client uuid, p_seq bigint, p_lines jsonb, p_total bigint, p_extra jsonb default '{}')
returns jsonb language sql as $$
  select tests.apply_sign(jsonb_build_object(
    'client_uuid', p_client, 'device_id', 'd0000000-0000-4000-8000-0000000000a1',
    'store_id', 'a1000000-0000-0000-0000-000000000001', 'register_id', 'a1e00000-0000-0000-0000-000000000001',
    'shift_id', 'a5f00000-0000-0000-0000-000000000001', 'receipt_seq', p_seq,
    'client_created_at', now(), 'lines', p_lines,
    'payments', case when p_total > 0 then jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', p_total))
                     else '[]'::jsonb end,
    'expected_total', p_total) || p_extra);
$$;

create function tests.flags_of(p_client uuid) returns text[] language sql security definer as $$
  select coalesce(array_agg(f.kind order by f.kind), '{}') from public.sync_flags f
  join public.orders o on o.id = f.order_id where o.client_uuid = p_client;
$$;

-- An upper bound that includes this (still open) test transaction's own rows.
create function tests.upper_now() returns text language sql as $$
  select ((pg_current_xact_id()::text)::bigint + 1)::text;
$$;

grant execute on all functions in schema tests to authenticated, anon;

-- ===========================================================================
-- Member keys
-- ===========================================================================
-- Same vector as tests/unit/offline.test.ts (WebCrypto on the till must agree with pgcrypto).
select is(tests.sign('sale|c1|r1|m1|1200'), '53f99f23fd096d99e830bb893af288dc208cb6f81d7918d8e24a8ff470225e62',
  'HMAC vector shared with the browser code');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '482613', 'bm90LTMyLWJ5dGVz', tests.test_wrapped()) $$),
  'invalid_payload', 'a key that is not 32 bytes is refused');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '482613', tests.test_secret(), '{"salt":"x"}') $$),
  'invalid_payload', 'a malformed wrapped key is refused');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '482613', tests.test_secret(), tests.test_wrapped()) $$),
  'ok', 'a cashier sets a PIN with an offline key');
select is(public.my_offline_key_status('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '{"has_pin": true, "has_key": true}'::jsonb,
  'the cashier now has a PIN and a key');
select throws_ok($$ select * from private.member_keys $$, '42501', null, 'member keys are not readable');
select tests.logout();

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(public.my_offline_key_status('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '{"has_pin": true, "has_key": false}'::jsonb,
  'a pre-Phase-4 PIN has no offline key yet');
select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '258046', tests.test_secret(), tests.test_wrapped());
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '135792', tests.test_secret(), tests.test_wrapped());
create temp table old_mgr_key as select tests.key_of('a0000000-0000-0000-0000-0000000000a4') as id;
select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '135792', tests.test_secret(), tests.test_wrapped());
select results_eq($$ select pin_length from public.member_pins $$, $$ values (6::smallint) $$,
  'a manager reads their own pin_length: 6 once set');
select tests.logout();
select is((select pin_length from public.member_pins where member_id = 'b0000000-0000-0000-0000-0000000000b2'), null,
  'a PIN set before the 6-digit rule has no length: the member must change it');
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a4' and revoked_at is null),
  1::bigint, 'setting a PIN again revokes the previous keys (till enrollments too)');

-- ===========================================================================
-- Device sales: idempotent, receipt numbers from the device
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000001', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000)) $$),
  'invalid_payload', 'a device sale must carry its receipt_seq');
select is(public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000001', 7,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000)) ->> 'receipt_number',
  'A1-R1-000007', 'the device receipt number is used as printed');
select is((select count(*) from (
    select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000001', 7,
      '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000)) ->> 'replayed' r
    from generate_series(1, 10)) x where r = 'true'), 10::bigint, 'the same sale sent 10 more times replays 10 times');
select tests.logout();
select is((select count(*) from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000001'), 1::bigint,
  'one order after 11 sends');
select is((select count(*) from public.inventory_movements m join public.orders o on o.id = m.order_id
           where o.client_uuid = 'c1000000-0000-4000-8000-000000000001'), 1::bigint, 'one stock movement after 11 sends');
select is((select last_seq from public.register_counters where register_id = 'a1e00000-0000-0000-0000-000000000001'), 7::bigint,
  'the counter follows the device');

-- Two registers of one branch sell offline at once: separate sequences.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000002', 7,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '{"register_id":"a1e00000-0000-0000-0000-000000000002","shift_id":"a5f00000-0000-0000-0000-000000000002","device_id":"d0000000-0000-4000-8000-0000000000a2"}')) ->> 'receipt_number',
  'A1-R2-000007', 'register 2 numbers independently');

-- A forced takeover can print a number twice: both sales are kept, the second is suffixed and flagged.
select is(public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000003', 7,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]', 2000)) ->> 'receipt_number',
  'A1-R1-000007/2', 'a colliding receipt number is suffixed, never refused');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000003'), '{receipt_number_conflict}', 'and flagged');
select is(public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000004', 7,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000,"tax_rate_bp":0}]', 3000)) ->> 'receipt_number',
  'A1-R1-000007/3', 'a third collision gets /3');

-- ===========================================================================
-- Prices at the time of sale
-- ===========================================================================
select tests.logout();
update public.product_variants set price = 1200 where id = 'a5000000-0000-0000-0000-000000000002';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000010', 10,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000)) $$),
  'ok', 'a device sale at the price before a change is recorded as sold');
select is((select unit_price from public.order_items i join public.orders o on o.id = i.order_id
           where o.client_uuid = 'c1000000-0000-4000-8000-000000000010'), 1000::bigint, 'at the old price');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000010'), '{price_differs}', 'flagged price_differs');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000011', 11,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":900,"tax_rate_bp":0}]', 900)) $$),
  'price_unknown', 'a price the item never had is refused');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000011', 11,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]', 1000)) $$),
  'price_unknown', 'an old price without its tax rate is refused');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000011', 11,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":1400}]', 1000)) $$),
  'price_unknown', 'an old price with another tax rate is refused');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000011', 11,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200)) $$),
  'ok', 'the current price is fine');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000011'), '{}', 'and not flagged');
select tests.logout();
update public.variant_price_history set valid_to = now() - interval '31 days'
where variant_id = 'a5000000-0000-0000-0000-000000000002' and price = 1000;
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000012', 12,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000)) $$),
  'price_unknown', 'a price older than 30 days is refused');
-- The online (non-device) path keeps price_changed.
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000013', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]', 1000, '{"device_id":null}')) $$),
  'price_changed', 'a payload without device_id still gets price_changed');

-- ===========================================================================
-- Recorded as it happened: archived item, inactive customer, closed shift, negative stock
-- ===========================================================================
select tests.logout();
update public.product_variants set is_active = false where id = 'a5000000-0000-0000-0000-000000000005';
update public.shifts set status = 'closed', closed_at = now(), closed_by = opened_by, counted_cash = 0
where id = 'a5f00000-0000-0000-0000-000000000002';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000020', 20,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000005","quantity":1,"unit_price":500,"tax_rate_bp":0}]', 500,
    '{"customer_id":"acc00000-0000-0000-0000-000000000002","offline":true}')) $$),
  'ok', 'an archived item sold to an inactive customer offline is recorded');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000020'), '{inactive_customer,inactive_item,negative_stock}',
  'flagged: inactive customer, inactive item, negative stock (sold offline)');
select is((select sold_offline from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000020'), true,
  'the order is marked sold offline');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000021', 8,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200,
    '{"register_id":"a1e00000-0000-0000-0000-000000000002","shift_id":"a5f00000-0000-0000-0000-000000000002","device_id":"d0000000-0000-4000-8000-0000000000a2"}')) $$),
  'ok', 'a sale on a shift closed meanwhile is recorded');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000021'), '{late_shift}', 'flagged late_shift');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000022', 9,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200,
    '{"register_id":"a1e00000-0000-0000-0000-000000000002","shift_id":"a5f00000-0000-0000-0000-000000000002","device_id":null,"receipt_seq":null}')) $$),
  'shift_not_open', 'online sales still need an open shift');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000023', 23,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200,
    '{"shift_id":"a5f00000-0000-0000-0000-000000000002"}')) $$),
  'shift_not_open', 'a shift of another register is refused');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000024', 24,
    '[{"variant_id":"b5000000-0000-0000-0000-000000000001","quantity":1,"unit_price":1500,"tax_rate_bp":0}]', 1500)) $$),
  'variant_unavailable', 'an item of another org is refused');
select tests.logout();

-- ===========================================================================
-- Acting member (PIN switch on the till) and signed approvals
-- ===========================================================================
-- The manager's session syncs a sale the cashier made after unlocking the till with their PIN.
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000030', 30,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200, %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000030', 'a0000000-0000-0000-0000-0000000000a3', 1200))),
  'ok', 'a signed sale of another member syncs');
select results_eq($$ select created_by, synced_by from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000030' $$,
  $$ values ('33333333-3333-3333-3333-333333333333'::uuid, '44444444-4444-4444-4444-444444444444'::uuid) $$,
  'created_by is the cashier who sold, synced_by the session');
select is((select p.created_by from public.payments p join public.orders o on o.id = p.order_id
           where o.client_uuid = 'c1000000-0000-4000-8000-000000000030'), '33333333-3333-3333-3333-333333333333'::uuid,
  'payments are the cashier''s too');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000031', 31,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200, %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000031', 'a0000000-0000-0000-0000-0000000000a3', 1300))),
  'bad_proof', 'a proof over another total is refused');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000031', 31,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200, %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000031', 'a0000000-0000-0000-0000-0000000000a3', 1200)
      || jsonb_build_object('member_proof', tests.sign('sale|x', encode(extensions.digest('other', 'sha256'), 'base64'))))),
  'bad_proof', 'a proof made with another key is refused');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000031', 31,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200,
    '{"acting_member_id":"a0000000-0000-0000-0000-0000000000a3"}')) $$),
  'bad_proof', 'naming another member without a proof is refused');
-- The cashier's limits apply to a cashier's sale even when a manager's session syncs it.
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000032', 32,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1200,"tax_rate_bp":0}]', 6000,
    %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000032', 'a0000000-0000-0000-0000-0000000000a3', 6000)
      || '{"order_discount":{"kind":"percent","value":5000}}')),
  'approval_required', 'the acting cashier''s discount limit applies');
-- A manager approved it offline on the till (signed with the manager's key).
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000032', 32,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1200,"tax_rate_bp":0}]', 6000,
    %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000032', 'a0000000-0000-0000-0000-0000000000a3', 6000)
      || '{"order_discount":{"kind":"percent","value":5000}}'
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 5000,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000032|5000'))))),
  'approval_required', 'an approval for less than the discount is refused');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000032', 32,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1200,"tax_rate_bp":0}]', 6000,
    %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000032', 'a0000000-0000-0000-0000-0000000000a3', 6000)
      || '{"order_discount":{"kind":"percent","value":5000}}'
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a3',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a3'), 'amount', 6000,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000032|6000'))))),
  'approval_required', 'a cashier cannot approve');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000032', 32,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1200,"tax_rate_bp":0}]', 6000,
    %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000032', 'a0000000-0000-0000-0000-0000000000a3', 6000)
      || '{"order_discount":{"kind":"percent","value":5000}}'
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 6000,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000032|6000'))))),
  'ok', 'a manager''s signed approval lets the sale through');
select results_eq($$ select discount_approved_by, created_by from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000032' $$,
  $$ values ('44444444-4444-4444-4444-444444444444'::uuid, '33333333-3333-3333-3333-333333333333'::uuid) $$,
  'approved by the manager, sold by the cashier');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000032'), '{offline_approval}', 'flagged offline_approval');
select is((select count(*) from public.discount_approvals where order_client_uuid = 'c1000000-0000-4000-8000-000000000032'
             and used_at is not null), 1::bigint, 'the approval is recorded, used');
-- An approval signed with a key revoked before the sale doesn't count.
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000033', 33,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1200,"tax_rate_bp":0}]', 6000,
    %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000033', 'a0000000-0000-0000-0000-0000000000a3', 6000)
      || '{"order_discount":{"kind":"percent","value":5000}}'
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', (select id from old_mgr_key), 'amount', 6000,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000033|6000'))))),
  'approval_required', 'a key revoked before the sale does not approve');
select tests.logout();

-- A sale signed before the key was revoked still syncs, flagged.
create temp table cashier_proof as
  select tests.acting('c1000000-0000-4000-8000-000000000034', 'a0000000-0000-0000-0000-0000000000a3', 1200) as a;
grant select on cashier_proof to authenticated;
update private.member_keys set revoked_at = now() + interval '1 minute'
where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at is null;
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000034', 34,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200, %L)) $$,
    (select a from cashier_proof))),
  'ok', 'a key revoked after the sale still verifies it');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000034'), '{revoked_key}', 'flagged revoked_key');
select tests.logout();
update private.member_keys set revoked_at = null where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at > now();

-- Org B can't use org A's member, even with a valid signature.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of(format($$ select public.complete_order(tests.apply_sign(jsonb_build_object(
    'client_uuid', 'c1000000-0000-4000-8000-000000000035', 'device_id', 'd0000000-0000-4000-8000-0000000000b1',
    'store_id', 'b1000000-0000-0000-0000-000000000001', 'register_id', 'b1e00000-0000-0000-0000-000000000001',
    'shift_id', (select id from public.shifts where register_id = 'b1e00000-0000-0000-0000-000000000001' limit 1),
    'receipt_seq', 1, 'lines', '[{"variant_id":"b5000000-0000-0000-0000-000000000001","quantity":1,"unit_price":1500,"tax_rate_bp":0}]'::jsonb,
    'payments', '[{"method":"cash","amount":1500}]'::jsonb, 'expected_total', 1500) || %L)) $$,
    tests.acting('c1000000-0000-4000-8000-000000000035', 'a0000000-0000-0000-0000-0000000000a3', 1500, 'b1e00000-0000-0000-0000-000000000001'))),
  'bad_proof', 'a member of another org cannot be named');
select tests.logout();

-- ===========================================================================
-- Held orders
-- ===========================================================================
create function tests.held(p_cart uuid, p_member uuid, p_action text, p_extra jsonb default '{}', p_base int default 0)
returns jsonb language sql as $$
  select jsonb_build_object('cart_uuid', p_cart, 'store_id', 'a1000000-0000-0000-0000-000000000001',
    'register_id', 'a1e00000-0000-0000-0000-000000000001', 'acting_member_id', p_member,
    'acting_key_id', tests.key_of(p_member), 'cart', '{"lines":[{"x":1}]}'::jsonb, 'base_version', p_base,
    'member_proof', tests.sign(case p_action when 'hold' then format('hold|%s|%s|%s', p_cart, p_member, p_base)
                                             else format('%s|%s|%s', p_action, p_cart, p_member) end)) || p_extra;
$$;
grant execute on function tests.held(uuid, uuid, text, jsonb, int) to authenticated;

select tests.login_as('33333333-3333-3333-3333-333333333333');
select throws_ok($$ insert into public.held_orders (cart_uuid, org_id, store_id, register_id, owner_member_id, owner_user_id, cart)
  values (gen_random_uuid(), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', '33333333-3333-3333-3333-333333333333', '{}') $$,
  '42501', null, 'held orders cannot be inserted directly');
select is(tests.update_count('held_orders', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'nor updated directly');
select is(public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', 'hold')),
  '{"ok": true, "version": 1}'::jsonb, 'the cashier holds a cart');
select is(public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', 'hold')),
  '{"ok": true, "version": 1}'::jsonb, 'sending the same hold again is fine');
select is(public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', 'hold',
    '{"cart":{"lines":[]}}')) ->> 'reason', 'conflict', 'a different write from an old version conflicts');
select is(tests.hint_of($$ select public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001',
    'a0000000-0000-0000-0000-0000000000a4', 'hold', '{"member_proof":"00"}')) $$), 'bad_proof',
  'holding as another member needs a valid proof');
select tests.logout();

-- The owner (another session, same till) resumes it without approval; anyone else needs one.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(public.update_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a1', 'resume'), 'resume') ->> 'reason',
  'approval_required', 'someone else cannot resume a held order without approval');
select is(public.update_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a1', 'discard'), 'discard') ->> 'reason',
  'approval_required', 'nor discard it');
select is(public.update_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', 'resume'), 'resume'),
  '{"ok": true, "version": 2}'::jsonb, 'the owner resumes it (signed) from any session');
select is(public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a3', 'hold', '{}', 2)),
  '{"ok": true, "version": 3}'::jsonb, 'and holds it again');
select is(public.update_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a4', 'resume',
    jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a1',
      'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a1'),
      'proof', tests.sign('takeover|resume|c4000000-0000-4000-8000-000000000001|a0000000-0000-0000-0000-0000000000a4')))), 'resume'),
  '{"ok": true, "version": 4}'::jsonb, 'the manager takes it over with the owner''s signed approval');
select is((select owner_user_id from public.held_orders where cart_uuid = 'c4000000-0000-4000-8000-000000000001'),
  '44444444-4444-4444-4444-444444444444'::uuid, 'the takeover changes the owner');
select is((select count(*) from public.audit_log where action = 'held_order.resume' and entity_id = 'c4000000-0000-4000-8000-000000000001'),
  1::bigint, 'and is audited');
select tests.logout();

-- Selling a held cart marks it sold; it can't come back.
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c4000000-0000-4000-8000-000000000001', 40,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1200,"tax_rate_bp":0}]', 1200)) $$),
  'ok', 'the manager sells the cart');
select is((select status from public.held_orders where cart_uuid = 'c4000000-0000-4000-8000-000000000001'), 'sold',
  'the held order is sold');
select is(public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a4', 'hold', '{}', 5)) ->> 'reason',
  'gone', 'a sold cart cannot be held again');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.save_held_order(tests.held(gen_random_uuid(), 'b0000000-0000-0000-0000-0000000000b2', 'hold')) $$),
  'not_allowed', 'org B cannot hold orders on org A''s register');
select tests.logout();

-- ===========================================================================
-- Devices
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.claim_register('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1'),
  jsonb_build_object('ok', true, 'last_seq', 40), 'the device that holds the register re-claims it and gets the last seq');
select is(public.claim_register('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff') ->> 'reason',
  'in_use', 'another device cannot take a register in use');
select is(tests.hint_of($$ select public.claim_register('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff', true) $$),
  'not_allowed', 'a cashier cannot force it');
select is(public.register_heartbeat('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1', 3, 1, now(), 'test'),
  '{"ok": true}'::jsonb, 'heartbeat from the owning device');
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.claim_register('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff', true),
  jsonb_build_object('ok', true, 'last_seq', 40), 'a manager forces the move; the new device continues after 40');
select is((select count(*) from public.audit_log where action = 'register.takeover'), 1::bigint, 'audited');
select is(public.register_heartbeat('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1', 0, 0, null, 'test'),
  '{"ok": false, "reason": "evicted"}'::jsonb, 'the old device learns it was evicted');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.claim_register('a1e00000-0000-0000-0000-000000000001', gen_random_uuid()) $$),
  'register_unavailable', 'org B cannot claim org A''s register');
select is(tests.hint_of($$ select public.register_heartbeat('a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 0, 0, null, 'x') $$),
  'not_allowed', 'nor send its heartbeat');
select tests.logout();

-- Stale-register alert: only owners/managers; a register silent past sync_alert_hours with a shift open.
update public.register_devices set last_seen_at = now() - interval '5 hours' where register_id = 'a1e00000-0000-0000-0000-000000000001';
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is((select stale from public.register_sync_status('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
           where register_id = 'a1e00000-0000-0000-0000-000000000001'), true, 'R1 silent for 5 h (alert at 4 h) is stale');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.register_sync_status('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$), 'not_allowed',
  'cashiers do not get the register alert');
select tests.logout();

-- ===========================================================================
-- Failures and flags
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table bad as select tests.dsale('c1000000-0000-4000-8000-000000000050', 50,
  '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":999,"tax_rate_bp":0}]', 999) as p;
select is(tests.hint_of($$ select public.report_sync_failure((select p from bad), 'price_unknown', null) $$), 'ok',
  'the device reports a refused sale');
select is(tests.hint_of($$ select public.report_sync_failure((select p from bad), 'price_unknown', null) $$), 'ok',
  'reporting again counts the attempt');
select is((select attempts from public.sync_failures where client_uuid = 'c1000000-0000-4000-8000-000000000050'), 2,
  'the reporting cashier sees it, with 2 attempts');
select is(tests.hint_of($$ select public.retry_sync_failure('c1000000-0000-4000-8000-000000000050') $$), 'not_allowed',
  'a cashier cannot retry from the server');
select is(tests.hint_of($$ select public.resolve_sync_item('flag', (select id from public.sync_flags limit 1), null) $$),
  'not_allowed', 'a cashier cannot resolve flags');
select tests.logout();

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.retry_sync_failure('c1000000-0000-4000-8000-000000000050') ->> 'hint', 'price_unknown',
  'a retry that still fails keeps the failure open');
select tests.logout();
update public.product_variants set price = 999 where id = 'a5000000-0000-0000-0000-000000000002';
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.retry_sync_failure('c1000000-0000-4000-8000-000000000050'),
  '{"ok": true, "receipt_number": "A1-R1-000050"}'::jsonb, 'once the price exists the manager''s retry lands the sale');
select is((select resolution from public.sync_failures where client_uuid = 'c1000000-0000-4000-8000-000000000050'), 'synced',
  'and settles the failure');
select is((select created_by from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000050'),
  '33333333-3333-3333-3333-333333333333'::uuid, 'a retried unsigned payload stays the reporting cashier''s, not the manager''s');
select is(public.retry_sync_failure('c1000000-0000-4000-8000-000000000050'),
  '{"ok": true, "receipt_number": "A1-R1-000050"}'::jsonb, 'retrying again replays, no second sale');
select is(tests.hint_of($$ select public.resolve_sync_item('failure', 'c5000000-0000-4000-8000-0000000000a1', '  ') $$),
  'note_required', 'dismissing a failure needs a note');
select is(tests.hint_of($$ select public.resolve_sync_item('failure', 'c5000000-0000-4000-8000-0000000000a1', 'paper receipt checked') $$),
  'ok', 'a manager dismisses a failure with a note');
select is(tests.hint_of($$ select public.resolve_sync_item('flag', (select f.id from public.sync_flags f
    join public.orders o on o.id = f.order_id where o.client_uuid = 'c1000000-0000-4000-8000-000000000010'), null) $$),
  'ok', 'a manager resolves a flag');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.retry_sync_failure('c5000000-0000-4000-8000-0000000000a1') $$), 'not_allowed',
  'org B cannot retry org A''s failures');
select is(tests.hint_of($$ select public.report_sync_failure((select p from bad), 'x', null) $$), 'not_allowed',
  'nor report one for org A');
select tests.logout();
-- The device later sends the same sale: it replays (the retry already landed it).
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order((select p from bad)) ->> 'replayed', 'true', 'the device''s own resend replays');
select tests.logout();

-- ===========================================================================
-- Shift opened offline with a device-chosen id
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.open_shift('a1e00000-0000-0000-0000-000000000002', 0, 'c6000000-0000-4000-8000-000000000001',
                            'a5f00000-0000-0000-0000-0000000000f1'),
  'a5f00000-0000-0000-0000-0000000000f1'::uuid, 'a shift opened offline keeps the device id');
select is(public.open_shift('a1e00000-0000-0000-0000-000000000002', 0, 'c6000000-0000-4000-8000-000000000001',
                            'a5f00000-0000-0000-0000-0000000000f1'),
  'a5f00000-0000-0000-0000-0000000000f1'::uuid, 'sent again: same shift');
select is(public.open_shift('a1e00000-0000-0000-0000-000000000002', 0, 'c6000000-0000-4000-8000-000000000002',
                            'a5f00000-0000-0000-0000-0000000000f2'),
  'a5f00000-0000-0000-0000-0000000000f1'::uuid, 'another device''s offline shift gets the shift already open');
select tests.logout();

-- ===========================================================================
-- Pull
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
-- Rows of a transaction that hasn't finished are never returned (they come in a later pull).
select is(jsonb_array_length(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', null, null) -> 'variants'), 0,
  'rows of a transaction still open are not pulled yet (upper = xmin)');
create temp table pull1 as select public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', tests.upper_now(), null, 2) as r;
select is(jsonb_array_length((select r from pull1) -> 'variants'), 2, 'pages hold p_limit rows');
select is(((select r from pull1) ->> 'has_more')::boolean, true, 'and say more are coming');
create temp table pull2 as select public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0',
  (select r ->> 'upper' from pull1), (select r -> 'after' from pull1), 2) as r;
select is(jsonb_array_length((select r from pull2) -> 'variants'), 1, 'the next page continues after the last row');
select is((select count(*) from (
    select jsonb_array_elements((select r from pull1) -> 'variants') ->> 'id'
    union select jsonb_array_elements((select r from pull2) -> 'variants') ->> 'id') x), 3::bigint,
  'three distinct variants over two pages (archived ones included)');
select ok(((select r from pull1) -> 'members') @> '[{"member_id":"a0000000-0000-0000-0000-0000000000a3"}]',
  'members of the branch come with the pull');
select ok(not ((select r from pull1)::text like '%secret%'), 'no key secret is ever pulled');
select is((select m -> 'wrapped' from jsonb_array_elements((select r from pull1) -> 'members') m
           where m ->> 'member_id' = 'a0000000-0000-0000-0000-0000000000a3'), tests.test_wrapped(), 'the cashier''s wrapped key is');
select ok(not ((select r from pull1) -> 'variants')::text like '%cost%', 'costs are not sent to the till');
select is((select r ->> 'last_seq' from pull1)::bigint, 50::bigint, 'the register''s last receipt seq');
select is(jsonb_array_length((select r from pull1) -> 'held'), 2, 'held orders of this register are pulled');
select is(jsonb_array_length(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', tests.upper_now(), null, null) -> 'variants'), 0,
  'nothing new after the cursor');
select is(tests.hint_of($$ select public.pos_sync_pull('b1e00000-0000-0000-0000-000000000001', '0', null, null) $$),
  'register_unavailable', 'a register of another org cannot be pulled');
select tests.logout();

-- ===========================================================================
-- Review fixes
-- ===========================================================================
-- Device mode needs a device that holds or held the register.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000060', 60,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":999,"tax_rate_bp":0}]', 999,
    '{"device_id":"d0000000-0000-4000-8000-0000000000ee"}')) $$),
  'unknown_device', 'an unregistered device can''t use device mode (archived items, old prices, closed shifts)');
-- A signature covers the goods and the tender: changing them breaks it.
create temp table signed_sale as select tests.dsale('c1000000-0000-4000-8000-000000000061', 61,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":999,"tax_rate_bp":0}]', 999,
    tests.acting('c1000000-0000-4000-8000-000000000061', 'a0000000-0000-0000-0000-0000000000a4', 999)) as p;
select tests.logout();
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.complete_order(jsonb_set((select p from signed_sale), '{payments,0,method}', '"card"')) $$),
  'bad_proof', 'swapping cash for card under someone''s signature is refused');
select is(tests.hint_of($$ select public.complete_order(jsonb_set((select p from signed_sale), '{client_created_at}', to_jsonb(now() - interval '1 day'))) $$),
  'bad_proof', 'backdating a signed sale is refused');
select is(tests.hint_of($$ select public.complete_order((select p from signed_sale)) $$), 'ok', 'the untouched signed sale syncs');
select tests.logout();
-- A retried unsigned payload keeps the cashier's limits (the manager's session doesn't lend its role).
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table greedy as select tests.dsale('c1000000-0000-4000-8000-000000000062', 62,
  '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 0,
  '{"order_discount":{"kind":"percent","value":10000}}') as p;
grant select on greedy to authenticated;
select public.report_sync_failure((select p from greedy), 'approval_required', null);
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.retry_sync_failure('c1000000-0000-4000-8000-000000000062') ->> 'hint', 'approval_required',
  'a manager''s retry doesn''t approve a cashier''s 100% discount');
select tests.logout();
-- Another member can't overwrite a failure someone else reported.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select public.report_sync_failure((select p from greedy) || '{"note":"mine now"}', 'x', null);
select tests.logout();
select is((select payload ->> 'note' from public.sync_failures where client_uuid = 'c1000000-0000-4000-8000-000000000062'), null,
  'another member''s report doesn''t replace the payload');
-- An approval to resume someone's held cart doesn't let anyone discard it.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select public.save_held_order(tests.held('c4000000-0000-4000-8000-000000000002', 'a0000000-0000-0000-0000-0000000000a3', 'hold'));
select is(public.update_held_order(tests.held('c4000000-0000-4000-8000-000000000002', 'a0000000-0000-0000-0000-0000000000a4', 'discard',
    jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a1',
      'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a1'),
      'proof', tests.sign('takeover|resume|c4000000-0000-4000-8000-000000000002|a0000000-0000-0000-0000-0000000000a4')))), 'discard') ->> 'reason',
  'approval_required', 'a resume approval can''t be used to discard');
select tests.logout();
-- A key revoked more than a week ago verifies nothing, whatever date the device claims.
update private.member_keys set revoked_at = now() - interval '8 days'
where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at is null;
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000063', 63,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":999,"tax_rate_bp":0}]', 999,
    (select a from cashier_proof) || jsonb_build_object('sign_total', 999, 'client_uuid', 'c1000000-0000-4000-8000-000000000063')
      || jsonb_build_object('client_created_at', now() - interval '9 days'))) $$),
  'bad_proof', 'a key revoked over a week ago is refused, even for a backdated sale');
select tests.logout();
-- A manager who left after approving offline: the approval still counts (key made as a manager), flagged.
update public.org_members set status = 'disabled' where id = 'a0000000-0000-0000-0000-0000000000a4';
update private.member_keys set revoked_at = null where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at < now();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000064', 64,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 4995,
    %L)) $$, '{"order_discount":{"kind":"percent","value":5000}}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 4995,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000064|4995'))))),
  'ok', 'an approval signed by a manager who left since still lands');
select is(tests.flags_of('c1000000-0000-4000-8000-000000000064'), '{approver_inactive,offline_approval}', 'flagged approver_inactive');
-- A cashier's key never approves, active or not.
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000065', 65,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 4995,
    %L)) $$, '{"order_discount":{"kind":"percent","value":5000}}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a3',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a3'), 'amount', 4995,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000065|4995'))))),
  'approval_required', 'a cashier''s key can''t approve');
select tests.logout();
update public.org_members set status = 'active' where id = 'a0000000-0000-0000-0000-0000000000a4';
-- A refused sale a manager closed by hand is settled: the till's next send learns it.
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table closed_sale as select tests.dsale('c1000000-0000-4000-8000-000000000066', 66,
  '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":5,"tax_rate_bp":0}]', 5) as p;
grant select on closed_sale to authenticated;
select public.report_sync_failure((select p from closed_sale), 'price_unknown', null);
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select public.resolve_sync_item('failure', 'c1000000-0000-4000-8000-000000000066', 're-entered by hand');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order((select p from closed_sale)) ->> 'dismissed', 'true', 'the till learns the sale was closed by hand');
select is((select count(*) from public.orders where client_uuid = 'c1000000-0000-4000-8000-000000000066'), 0::bigint, 'and no order is made');
select tests.logout();

-- ===========================================================================
-- Owner/manager keys: enrolled per till, never pulled, capped offline
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table pulled as select public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', tests.upper_now(), null) as r;
select is((select count(*) from jsonb_array_elements((select r from pulled) -> 'members') m
           where m ->> 'role' in ('owner', 'manager') and m -> 'wrapped' <> 'null'::jsonb), 0::bigint,
  'no owner or manager key is ever pulled');
select isnt((select m ->> 'key_id' from jsonb_array_elements((select r from pulled) -> 'members') m
             where m ->> 'member_id' = 'a0000000-0000-0000-0000-0000000000a3'), null, 'the cashier''s own key is');
select ok(((select r from pulled) -> 'till_keys') @> jsonb_build_array(jsonb_build_object(
  'member_id', 'a0000000-0000-0000-0000-0000000000a1', 'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a1'))),
  'the till learns which of its enrolled keys still work');
-- Enrollment: on the register's current device, with the approver's PIN checked by the server.
select is(public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff',
    'a0000000-0000-0000-0000-0000000000a1', '2580', tests.test_secret(), tests.test_wrapped()) ->> 'reason', 'pin_too_short',
  'a 4-digit PIN can''t enroll (a till key is wrapped by it)');
select tests.logout();
update public.member_pins set pin_hash = extensions.crypt('258046', extensions.gen_salt('bf', 4))
where member_id = 'a0000000-0000-0000-0000-0000000000a1';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff',
    'a0000000-0000-0000-0000-0000000000a1', '000000', tests.test_secret(), tests.test_wrapped()) ->> 'reason', 'wrong_pin',
  'a wrong PIN enrolls nothing (and counts as a failed attempt)');
select is(public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff',
    'a0000000-0000-0000-0000-0000000000a3', '482613', tests.test_secret(), tests.test_wrapped()) ->> 'reason', 'not_approver',
  'cashiers aren''t enrolled as approvers');
select is(tests.hint_of($$ select public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1',
    'a0000000-0000-0000-0000-0000000000a1', '258046', tests.test_secret(), tests.test_wrapped()) $$), 'unknown_device',
  'only on the register''s current device');
select is(public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000ff',
    'a0000000-0000-0000-0000-0000000000a1', '258046', tests.test_secret(), tests.test_wrapped()) ->> 'ok', 'true',
  'the owner enrolls on the till with their PIN');
select tests.logout();
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a1'
           and register_id = 'a1e00000-0000-0000-0000-000000000001' and revoked_at is null), 1::bigint,
  'one live key per approver per till');
select is((select count(*) from public.audit_log where action = 'till_key.enroll'), 1::bigint, 'enrollment is audited');
-- An owner's own key (set_my_pin) never signs on a till; a till key signs only for its register.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000070', 70,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 4995,
    %L)) $$, '{"order_discount":{"kind":"percent","value":5000}}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a1',
           'key_id', tests.own_key_of('a0000000-0000-0000-0000-0000000000a1'),
           'amount', 4995, 'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000070|4995'))))),
  'approval_required', 'an owner''s own key doesn''t approve on a till');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000071', 71,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 4995,
    %L)) $$, '{"order_discount":{"kind":"percent","value":5000},"register_id":"a1e00000-0000-0000-0000-000000000002","shift_id":"a5f00000-0000-0000-0000-0000000000f1","device_id":"d0000000-0000-4000-8000-0000000000a2"}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 4995,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000071|4995'))))),
  'approval_required', 'a key enrolled on R1 doesn''t approve on R2');
select tests.logout();
-- Offline approvals stop at the org's cap; above it the till asks online (approval_id).
update public.organizations set max_offline_approval_bp = 2000, max_offline_approval_amount = 50000
where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000072', 72,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 7992,
    %L)) $$, '{"order_discount":{"kind":"amount","value":1998}}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 1998,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000072|1998'))))),
  'ok', 'a 20% discount approved on the till is within the cap');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000073', 73,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 7991,
    %L)) $$, '{"order_discount":{"kind":"amount","value":1999}}'::jsonb
      || jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
           'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 1999,
           'proof', tests.sign('approve|c1000000-0000-4000-8000-000000000073|1999'))))),
  'approval_required', 'one piaster over 20% needs the online approval');
select tests.logout();

-- Keys die with the access they were made under.
select tests.logout();
select is((select count(*) from private.member_keys k where k.register_id = 'a1e00000-0000-0000-0000-000000000001'
           and k.revoked_at is null and k.device_id <> (select device_id from public.register_devices
             where register_id = 'a1e00000-0000-0000-0000-000000000001' and released_at is null)), 0::bigint,
  'moving the register to another device revoked the keys enrolled on the old one');
update public.org_members set role = 'manager' where id = 'a0000000-0000-0000-0000-0000000000a3';
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at is null),
  0::bigint, 'a role change revokes the member''s keys');
-- A key made as cashier signs with a cashier's rights even after a promotion (signed before it).
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of(format($$ select public.complete_order(tests.dsale('c1000000-0000-4000-8000-000000000074', 74,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":999,"tax_rate_bp":0}]', 4995,
    %L)) $$, (select a from cashier_proof) || jsonb_build_object('sign_total', 4995, 'client_uuid', 'c1000000-0000-4000-8000-000000000074')
      || '{"order_discount":{"kind":"percent","value":5000}}'::jsonb
      || jsonb_build_object('client_created_at', now() - interval '1 hour'))),
  'approval_required', 'the old cashier key of a promoted member can''t skip the discount limit');
select tests.logout();
update public.org_members set role = 'cashier' where id = 'a0000000-0000-0000-0000-0000000000a3';
delete from public.member_stores where member_id = 'a0000000-0000-0000-0000-0000000000a4'
  and store_id = 'a1000000-0000-0000-0000-000000000001';
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a4'
           and register_id = 'a1e00000-0000-0000-0000-000000000001' and revoked_at is null), 0::bigint,
  'losing a branch revokes the till keys on its registers');

-- Registers' device ids are for owners/managers.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((select count(*) from public.register_devices), 0::bigint, 'cashiers can''t read device ids');
select tests.logout();

-- ===========================================================================
-- Grants
-- ===========================================================================
select ok(not has_function_privilege('anon', 'public.pos_sync_pull(uuid, text, text, jsonb, integer)', 'execute'), 'anon cannot pull');
select ok(not has_function_privilege('anon', 'public.save_held_order(jsonb)', 'execute'), 'anon cannot hold orders');
select ok(not has_function_privilege('anon', 'public.claim_register(uuid, uuid, boolean)', 'execute'), 'anon cannot claim registers');
select ok(not has_table_privilege('authenticated', 'private.member_keys', 'select'), 'member keys are not readable');

select * from finish();
rollback;
