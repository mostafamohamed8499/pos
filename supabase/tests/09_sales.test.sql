-- Phase 3 sales: complete_order (idempotency, stock, totals in piasters, payments, scale labels,
-- receipt numbers, discount approvals), open_shift, POS reads and the RLS around them.
begin;
\ir fixtures/tenants.psql
select no_plan();

-- ---------------------------------------------------------------------------
-- Extra fixtures (as postgres)
-- ---------------------------------------------------------------------------
insert into public.products (id, org_id, category_id, name_ar, name_en) values
  ('ab000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null, 'بيبسي', 'Pepsi'),
  ('ab000000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null, 'تغليف', 'Wrapping'),
  ('ab000000-0000-0000-0000-000000000004', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ac000000-0000-0000-0000-000000000001', 'كمون', 'Cumin'),
  ('ab000000-0000-0000-0000-000000000005', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null, 'قديم', 'Old');
insert into public.product_variants (id, org_id, product_id, sell_by, price, price_per_kg, cost, sku, barcode, scale_plu, track_inventory, is_active) values
  ('a5000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000002', 'unit', 1000, null, 700, 'PEPSI', '12345670', null, true, true),
  ('a5000000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000003', 'unit', 250, null, null, 'WRAP', null, null, false, true),
  ('a5000000-0000-0000-0000-000000000004', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000004', 'weight', null, 4004, 3000, 'CUMIN', null, '123', true, true),
  ('a5000000-0000-0000-0000-000000000005', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ab000000-0000-0000-0000-000000000005', 'unit', 500, null, null, 'OLD', null, null, true, false);

-- Second register in A1 (no shift yet), an inactive register, and an inactive customer.
insert into public.registers (id, org_id, store_id, name, code) values
  ('a1e00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'A1 R2', 'R2');
insert into public.registers (id, org_id, store_id, name, code, is_active) values
  ('a1e00000-0000-0000-0000-000000000003', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'A1 R3', 'R3', false);
insert into public.customers (id, org_id, name, is_active) values
  ('acc00000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Gone', false);

-- A manager with no branch access, with a PIN.
insert into auth.users (id, email, aud, role) values
  ('77777777-7777-7777-7777-777777777777', 'manager2-a@test.local', 'authenticated', 'authenticated');
insert into public.org_members (id, org_id, user_id, role) values
  ('a0000000-0000-0000-0000-0000000000a7', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '77777777-7777-7777-7777-777777777777', 'manager');
insert into public.member_pins (member_id, org_id, pin_hash) values
  ('a0000000-0000-0000-0000-0000000000a7', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', extensions.crypt('4826', extensions.gen_salt('bf', 4)));

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
-- An A1/R1 sale on the fixture's open shift.
create function tests.payload(p_client uuid, p_lines jsonb, p_payments jsonb, p_expected bigint, p_extra jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object(
    'client_uuid', p_client,
    'store_id', 'a1000000-0000-0000-0000-000000000001',
    'register_id', 'a1e00000-0000-0000-0000-000000000001',
    'shift_id', 'a5f00000-0000-0000-0000-000000000001',
    'lines', p_lines, 'payments', p_payments, 'expected_total', p_expected) || p_extra;
$$;

-- The error hint (our error key) of a statement, or 'ok'. Failed statements roll back.
create function tests.hint_of(p_sql text) returns text language plpgsql as $$
declare
  v_hint text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return coalesce(nullif(v_hint, ''), sqlstate);
end;
$$;

create function tests.on_hand(p_store uuid, p_variant uuid) returns bigint language sql as $$
  select coalesce((select on_hand from public.inventory_levels where store_id = p_store and variant_id = p_variant), 0);
$$;

grant execute on all functions in schema tests to authenticated, anon;

-- ===========================================================================
-- Pricing vectors (identical to tests/unit/pricing.test.ts)
-- ===========================================================================
select is(private.div_round(5005, 10), 501::bigint, 'div_round: 500.5 → 501 (half up)');
select is(private.div_round(5004, 10), 500::bigint, 'div_round: 500.4 → 500');
select is(private.div_round(125 * 4004, 1000), 501::bigint, 'weight: 125 g × 40.04/kg = 5.005 EGP → 501');
select is(private.div_round(333 * 4004, 1000), 1333::bigint, 'weight: 333 g × 40.04/kg → 1333');
select is(private.div_round(999 * 4004, 1000), 4000::bigint, 'weight: 999 g × 40.04/kg → 4000');
select is(private.div_round(1 * 4004, 1000), 4::bigint, 'weight: 1 g × 40.04/kg → 4');

select is(private.price_order('[{"gross":1000},{"gross":1000},{"gross":1000}]', '{"kind":"amount","value":100}', true),
  '{"lines":[{"gross":1000,"line_discount":0,"order_discount_share":34,"tax":0,"line_total":966},
             {"gross":1000,"line_discount":0,"order_discount_share":33,"tax":0,"line_total":967},
             {"gross":1000,"line_discount":0,"order_discount_share":33,"tax":0,"line_total":967}],
    "subtotal":3000,"line_discount_total":0,"order_discount":100,"discount_total":100,"tax_total":0,"total":2900}'::jsonb,
  'V1: order discount split with largest remainder, ties to the first line');
select is(private.price_order('[{"gross":501,"discount":{"kind":"percent","value":1000}}]', '{"kind":"percent","value":500}', true),
  '{"lines":[{"gross":501,"line_discount":50,"order_discount_share":23,"tax":0,"line_total":428}],
    "subtotal":501,"line_discount_total":50,"order_discount":23,"discount_total":73,"tax_total":0,"total":428}'::jsonb,
  'V2: line 10% of 5.01 = 50.1 → 50; order 5% of 4.51 = 22.55 → 23');
select is(private.price_order('[{"gross":999},{"gross":1}]', '{"kind":"amount","value":500}', true) -> 'lines',
  '[{"gross":999,"line_discount":0,"order_discount_share":500,"tax":0,"line_total":499},
    {"gross":1,"line_discount":0,"order_discount_share":0,"tax":0,"line_total":1}]'::jsonb,
  'V3: equal remainders go to the earlier line, shares never exceed the line');
select is(private.price_order('[{"gross":1140,"tax_rate_bp":1400}]', null, true) -> 'lines' -> 0,
  '{"gross":1140,"line_discount":0,"order_discount_share":0,"tax":140,"line_total":1140}'::jsonb,
  'V4a: 14% VAT included in the price');
select is(private.price_order('[{"gross":1140,"tax_rate_bp":1400}]', null, false) -> 'lines' -> 0,
  '{"gross":1140,"line_discount":0,"order_discount_share":0,"tax":160,"line_total":1300}'::jsonb,
  'V4b: 14% VAT added on top (159.6 → 160)');
select is(private.price_order('[{"gross":700},{"gross":300}]', '{"kind":"percent","value":10000}', true) ->> 'total',
  '0', 'V5: 100% order discount → total 0');
select is(private.price_order('[{"gross":500,"discount":{"kind":"amount","value":900}}]', '{"kind":"percent","value":1000}', true),
  '{"lines":[{"gross":500,"line_discount":500,"order_discount_share":0,"tax":0,"line_total":0}],
    "subtotal":500,"line_discount_total":500,"order_discount":0,"discount_total":500,"tax_total":0,"total":0}'::jsonb,
  'V6: amount discount is capped at the line');
select is(private.price_order('[{"gross":5,"discount":{"kind":"percent","value":1000}}]', null, true) ->> 'total',
  '4', 'V7: 10% of 5 piasters = 0.5 → 1');
select is(tests.hint_of($$ select private.price_order('[{"gross":5,"discount":{"kind":"percent","value":10001}}]', null, true) $$),
  'invalid_discount', 'percent above 100% is refused');
select is(tests.hint_of($$ select private.price_order('[{"gross":5,"discount":{"kind":"free","value":1}}]', null, true) $$),
  'invalid_discount', 'unknown discount kind is refused');
select is(tests.hint_of($$ select private.price_order('[{"gross":5,"discount":{"kind":"amount","value":1.5}}]', null, true) $$),
  'invalid_discount', 'fractional piasters are refused');

-- ===========================================================================
-- Scale label parsing
-- ===========================================================================
select results_eq($$ select plu, value from private.parse_scale_barcode(
    '{"prefixes":["20","21"],"plu_length":5,"value":"weight"}', '2100123007509') $$,
  $$ values (123, 750::bigint) $$, 'weight label: prefix 21, PLU 00123, 750 g');
select is_empty($$ select * from private.parse_scale_barcode(
    '{"prefixes":["20","21"],"plu_length":5,"value":"weight"}', '2100123007500') $$, 'bad check digit → no label');
select is_empty($$ select * from private.parse_scale_barcode(
    '{"prefixes":["20"],"plu_length":5,"value":"weight"}', '2100123007509') $$, 'prefix not in the format → no label');
select results_eq($$ select plu, value from private.parse_scale_barcode(
    '{"prefixes":["2"],"plu_length":6,"value":"price"}', '2000123050003') $$,
  $$ values (123, 5000::bigint) $$, 'price label: prefix 2, PLU 000123, 50.00 EGP');
select ok(private.valid_scale_format('{"prefixes":["2"],"plu_length":6,"value":"price"}'), 'format 2+6+5 is valid');
select ok(not private.valid_scale_format('{"prefixes":["29"],"plu_length":5,"value":"weight"}'), 'prefix 29 (our own codes) is refused');
select ok(not private.valid_scale_format('{"prefixes":["2"],"plu_length":4,"value":"weight"}'), '7 value digits is refused');
select ok(not private.valid_scale_format('{"prefixes":["20"],"plu_length":5,"value":"kg"}'), 'unknown value kind is refused');
select throws_ok($$ update public.stores set scale_barcode = '{"prefixes":[],"plu_length":5,"value":"weight"}'
  where id = 'a1000000-0000-0000-0000-000000000001' $$, '23514', null, 'stores reject an invalid scale format');

-- ===========================================================================
-- Happy path as cashier A (A1, R1, open shift)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');

create temp table r1 as
select public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000001',
  '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000},
    {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000},
    {"variant_id":"a5000000-0000-0000-0000-000000000003","quantity":1,"unit_price":250}]',
  '[{"method":"cash","amount":10000,"tendered":20000},{"method":"card","amount":5250,"reference":"4421"}]',
  15250)) as r;
grant select on r1 to authenticated;

select is((select r ->> 'receipt_number' from r1), 'A1-R1-000001', 'first receipt of the register is A1-R1-000001');
select is((select (r ->> 'total')::bigint from r1), 15250::bigint, 'total = 120.00 + 30.00 + 2.50');
select is((select (r ->> 'change_due')::bigint from r1), 10000::bigint, 'change from cash only');
select is((select (r ->> 'replayed')::boolean from r1), false, 'first call is not a replay');

select tests.logout();
select results_eq($$ select status::text, subtotal, discount_total, total, paid_total, change_due, receipt_seq, shift_id, created_by
    from public.orders where client_uuid = 'c0000000-0000-4000-8000-000000000001' $$,
  $$ values ('completed', 15250::bigint, 0::bigint, 15250::bigint, 15250::bigint, 10000::bigint, 1::bigint,
             'a5f00000-0000-0000-0000-000000000001'::uuid, '33333333-3333-3333-3333-333333333333'::uuid) $$,
  'order row written as completed with totals, seq, shift and seller');
select results_eq($$ select i.name_ar, i.sell_by::text, i.quantity, i.unit_price, i.unit_cost, i.line_total, i.price_source
    from public.order_items i join public.orders o on o.id = i.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000001' order by i.sort_order $$,
  $$ values ('لوز', 'weight', 250::bigint, 48000::bigint, 38000::bigint, 12000::bigint, 'catalog'),
            ('بيبسي', 'unit', 3::bigint, 1000::bigint, 700::bigint, 3000::bigint, 'catalog'),
            ('تغليف', 'unit', 1::bigint, 250::bigint, null::bigint, 250::bigint, 'catalog') $$,
  'lines snapshot name, sell_by, price and cost from the catalog');
select results_eq($$ select p.method::text, p.amount, p.tendered_amount, p.change_amount, p.reference, p.shift_id
    from public.payments p join public.orders o on o.id = p.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000001' order by p.amount desc $$,
  $$ values ('cash', 10000::bigint, 20000::bigint, 10000::bigint, null::text, 'a5f00000-0000-0000-0000-000000000001'::uuid),
            ('card', 5250::bigint, null::bigint, null::bigint, '4421', 'a5f00000-0000-0000-0000-000000000001'::uuid) $$,
  'split payments recorded on the shift');
select results_eq($$ select m.variant_id, m.qty_delta, m.type::text, m.unit_cost
    from public.inventory_movements m join public.orders o on o.id = m.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000001' order by m.variant_id $$,
  $$ values ('a5000000-0000-0000-0000-000000000001'::uuid, -250::bigint, 'sale', 38000::bigint),
            ('a5000000-0000-0000-0000-000000000002'::uuid, -3::bigint, 'sale', 700::bigint) $$,
  'sale movements for tracked variants only');
select is(tests.on_hand('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001'), 9750::bigint,
  'stock: 10000 g − 250 g');
select is(tests.on_hand('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000002'), -3::bigint,
  'stock may go negative (a sale is never blocked)');
select is(tests.on_hand('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000003'), 0::bigint,
  'untracked variant has no stock row');
select is((select last_seq from public.register_counters where register_id = 'a1e00000-0000-0000-0000-000000000001'),
  1::bigint, 'register counter advanced to 1');

-- ===========================================================================
-- Idempotency
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table r1b as
select public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000001',
  '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000},
    {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000},
    {"variant_id":"a5000000-0000-0000-0000-000000000003","quantity":1,"unit_price":250}]',
  '[{"method":"cash","amount":10000,"tendered":20000},{"method":"card","amount":5250,"reference":"4421"}]',
  15250)) as r;
select is((select r ->> 'order_id' from r1b), (select r ->> 'order_id' from r1), 'retry returns the same order');
select is((select (r ->> 'replayed')::boolean from r1b), true, 'retry is flagged as a replay');
select is((select r ->> 'receipt_number' from r1b), 'A1-R1-000001', 'retry keeps the receipt number');
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]', '[]', 1000,
    '{"register_id":"a1e00000-0000-0000-0000-000000000002"}')) $$),
  'duplicate_request', 'same key from another register is refused');
select tests.logout();
select is((select count(*) from public.orders where client_uuid = 'c0000000-0000-4000-8000-000000000001'), 1::bigint,
  'still one order');
select is((select count(*) from public.inventory_movements m join public.orders o on o.id = m.order_id
           where o.client_uuid = 'c0000000-0000-4000-8000-000000000001'), 2::bigint, 'still two movements');
select is(tests.on_hand('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001'), 9750::bigint,
  'stock not deducted twice');
select is((select last_seq from public.register_counters where register_id = 'a1e00000-0000-0000-0000-000000000001'),
  1::bigint, 'retry does not consume a receipt number');

-- The key is global: another org reusing it gets a generic refusal and learns nothing.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.complete_order(jsonb_build_object(
    'client_uuid', 'c0000000-0000-4000-8000-000000000001', 'store_id', 'b1000000-0000-0000-0000-000000000001',
    'register_id', 'b1e00000-0000-0000-0000-000000000001', 'shift_id', 'b5f00000-0000-0000-0000-000000000001',
    'lines', '[{"variant_id":"b5000000-0000-0000-0000-000000000001","quantity":1,"unit_price":1500}]'::jsonb,
    'payments', '[{"method":"cash","amount":1500}]'::jsonb, 'expected_total', 1500)) $$),
  'duplicate_request', 'org B reusing org A''s key is refused');
select results_eq($$ select (public.complete_order(jsonb_build_object(
    'client_uuid', 'c0000000-0000-4000-8000-0000000000b1', 'store_id', 'b1000000-0000-0000-0000-000000000001',
    'register_id', 'b1e00000-0000-0000-0000-000000000001', 'shift_id', 'b5f00000-0000-0000-0000-000000000001',
    'lines', '[{"variant_id":"b5000000-0000-0000-0000-000000000001","quantity":2,"unit_price":1500}]'::jsonb,
    'payments', '[{"method":"wallet","amount":3000}]'::jsonb, 'expected_total', 3000))) ->> 'receipt_number' $$,
  $$ values ('B1-R1-000001') $$, 'org B numbers its own receipts independently');
select tests.logout();

-- ===========================================================================
-- Second sale, aggregation, untracked items
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000002',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":100,"unit_price":48000},
      {"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":150,"unit_price":48000}]',
    '[{"method":"instapay","amount":12000,"reference":"IP-1"}]', 12000)) ->> 'receipt_number',
  'A1-R1-000002', 'second receipt is A1-R1-000002');
select tests.logout();
select results_eq($$ select m.qty_delta from public.inventory_movements m join public.orders o on o.id = m.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000002' $$,
  $$ values (-250::bigint) $$, 'same variant on two lines → one aggregated movement');
select is(tests.on_hand('a1000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001'), 9500::bigint,
  'stock: 9750 − 250');

-- ===========================================================================
-- Totals and rounding through complete_order
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table r3 as
select public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000003',
  '[{"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":125,"unit_price":4004},
    {"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":333,"unit_price":4004},
    {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"discount":{"kind":"amount","value":50}}]',
  '[{"method":"cash","amount":2730,"tendered":3000}]', 2730,
  '{"order_discount":{"kind":"amount","value":54}}')) as r;
select tests.logout();
-- gross 501 + 1333 + 1000 = 2834; line discount 50; nets 501, 1333, 950 (Σ 2784);
-- order discount 54 → 9.71 / 25.85 / 18.42 → floor 9, 25, 18 (+2 by remainder: .85, .71) → 10, 26, 18.
select results_eq($$ select i.quantity, i.line_total, i.discount_amount, i.order_discount_share
    from public.order_items i join public.orders o on o.id = i.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000003' order by i.sort_order $$,
  $$ values (125::bigint, 491::bigint, 10::bigint, 10::bigint),
            (333::bigint, 1307::bigint, 26::bigint, 26::bigint),
            (1::bigint, 932::bigint, 68::bigint, 18::bigint) $$,
  'weight rounding half-up and order-discount allocation per line');
select results_eq($$ select subtotal, discount_total, order_discount_amount, total, change_due from public.orders
    where client_uuid = 'c0000000-0000-4000-8000-000000000003' $$,
  $$ values (2834::bigint, 104::bigint, 54::bigint, 2730::bigint, 270::bigint) $$,
  'order totals: Σ line totals = total, discount = line + order');

-- ===========================================================================
-- Validation (each failure rolls back completely)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":47000}]',
    '[{"method":"cash","amount":11750}]', 11750)) $$), 'price_changed', 'stale device price is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"cash","amount":1999}]', 1999)) $$), 'totals_mismatch', 'expected_total must match the server');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"cash","amount":1500}]', 2000)) $$), 'payment_mismatch', 'underpayment is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"card","amount":2500}]', 2000)) $$), 'payment_mismatch', 'card cannot pay more than the total');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"card","amount":2000,"tendered":5000}]', 2000)) $$), 'invalid_payment', 'only cash has a tendered amount');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"cash","amount":2000,"tendered":1000}]', 2000)) $$), 'invalid_payment', 'tendered below amount is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"other","amount":2000}]', 2000)) $$), 'invalid_payment', 'method "other" is not offered');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"cash","amount":0},{"method":"cash","amount":2000}]', 2000)) $$), 'invalid_payment', 'zero payments are refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"b5000000-0000-0000-0000-000000000001","quantity":1,"unit_price":1500}]',
    '[{"method":"cash","amount":1500}]', 1500)) $$), 'variant_unavailable', 'another org''s product cannot be sold');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000005","quantity":1,"unit_price":500}]',
    '[{"method":"cash","amount":500}]', 500)) $$), 'variant_unavailable', 'inactive product cannot be sold');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1.5,"unit_price":1000}]',
    '[{"method":"cash","amount":1500}]', 1500)) $$), 'invalid_quantity', 'fractional pieces are refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":0,"unit_price":48000}]',
    '[]', 0)) $$), 'invalid_quantity', 'zero grams are refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":-1,"unit_price":1000}]',
    '[]', -1000)) $$), 'invalid_quantity', 'negative quantities are refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(), '[]', '[]', 0)) $$),
  'invalid_payload', 'an empty cart is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(), '[]', '[]', 0) - 'lines') $$),
  'invalid_payload', 'missing lines are refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","unit_price":1000}]', '[{"method":"cash","amount":1000}]', 1000)) $$),
  'invalid_payload', 'a line without quantity is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]', '[{"method":"cash"}]', 1000)) $$),
  'invalid_payment', 'a payment without amount is refused');
select ok(not private.valid_scale_format('{"plu_length":5,"value":"weight"}'), 'a format without prefixes is refused');
select ok(not private.valid_scale_format('{"prefixes":["21"],"value":"weight"}'), 'a format without plu_length is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    (select jsonb_agg('{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}'::jsonb)
     from generate_series(1, 201)), '[]', 201000)) $$), 'invalid_payload', 'more than 200 lines is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000) - 'expected_total') $$), 'invalid_payload', 'expected_total is required');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, jsonb_build_object('note', repeat('x', 501)))) $$), 'note_too_long',
  'notes are limited to 500 characters');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"customer_id":"bcc00000-0000-0000-0000-000000000001"}')) $$),
  'customer_not_found', 'another org''s customer cannot be attached');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"customer_id":"acc00000-0000-0000-0000-000000000002"}')) $$),
  'customer_not_found', 'an inactive customer cannot be attached');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"register_id":"a1e00000-0000-0000-0000-000000000002"}')) $$),
  'shift_not_open', 'the shift must belong to the register');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"register_id":"a1e00000-0000-0000-0000-000000000003"}')) $$),
  'register_unavailable', 'an inactive register cannot sell');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"register_id":"a2e00000-0000-0000-0000-000000000002"}')) $$),
  'register_unavailable', 'a register of another branch cannot be used');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000,
    '{"store_id":"a2000000-0000-0000-0000-000000000002","register_id":"a2e00000-0000-0000-0000-000000000002"}')) $$),
  'not_allowed', 'cashier cannot sell in a branch they are not assigned to');
select tests.logout();

-- A closed shift can't take sales.
update public.shifts set status = 'closed', closed_at = now(), closed_by = '33333333-3333-3333-3333-333333333333',
  counted_cash = 0 where id = 'a5f00000-0000-0000-0000-000000000001';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000)) $$), 'shift_not_open', 'a closed shift cannot take sales');
select tests.logout();
update public.shifts set status = 'open', closed_at = null, closed_by = null, counted_cash = null
  where id = 'a5f00000-0000-0000-0000-000000000001';

select is((select count(*) from public.orders where store_id = 'a1000000-0000-0000-0000-000000000001'
           and client_uuid::text like 'c0000000%'), 3::bigint, 'failed attempts left no orders behind');
select is((select last_seq from public.register_counters where register_id = 'a1e00000-0000-0000-0000-000000000001'),
  3::bigint, 'failed attempts consumed no receipt numbers');

-- ===========================================================================
-- Scale labels through complete_order
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000004',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":750,"unit_price":4004,"scale_barcode":"2100123007509"}]',
    '[{"method":"cash","amount":3003}]', 3003)) ->> 'total', '3003', 'weight label: 750 g × 40.04/kg = 30.03');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":700,"unit_price":4004,"scale_barcode":"2100123007509"}]',
    '[{"method":"cash","amount":2803}]', 2803)) $$), 'scale_label_invalid', 'device grams must match the label');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":750,"unit_price":48000,"scale_barcode":"2100123007509"}]',
    '[{"method":"cash","amount":36000}]', 36000)) $$), 'scale_label_invalid', 'label PLU must belong to the product');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":750,"unit_price":4004,"scale_barcode":"2100123007500"}]',
    '[{"method":"cash","amount":3003}]', 3003)) $$), 'scale_label_invalid', 'bad check digit is refused');
select tests.logout();

update public.stores set scale_barcode = '{"prefixes":["2"],"plu_length":6,"value":"price"}'
  where id = 'a1000000-0000-0000-0000-000000000001';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000005',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000004","quantity":1249,"unit_price":4004,"scale_barcode":"2000123050003"}]',
    '[{"method":"cash","amount":5000}]', 5000)) ->> 'total', '5000', 'price label: the printed 50.00 is charged');
select tests.logout();
select results_eq($$ select i.quantity, i.line_total, i.price_source, i.scale_barcode
    from public.order_items i join public.orders o on o.id = i.order_id
    where o.client_uuid = 'c0000000-0000-4000-8000-000000000005' $$,
  $$ values (1249::bigint, 5000::bigint, 'scale_label', '2000123050003') $$,
  'price label: grams derived (5000 × 1000 / 4004 = 1248.75 → 1249)');

-- ===========================================================================
-- POS reads
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select results_eq($$ select variant_id, scale_grams, scale_price from public.pos_find_code('a1000000-0000-0000-0000-000000000001', '2000123050003') $$,
  $$ values ('a5000000-0000-0000-0000-000000000004'::uuid, null::bigint, 5000::bigint) $$, 'pos_find_code parses a price label');
select results_eq($$ select variant_id from public.pos_find_code('a1000000-0000-0000-0000-000000000001', '12345670') $$,
  $$ values ('a5000000-0000-0000-0000-000000000002'::uuid) $$, 'pos_find_code finds a barcode');
select results_eq($$ select variant_id from public.pos_find_code('a1000000-0000-0000-0000-000000000001', 'CUMIN') $$,
  $$ values ('a5000000-0000-0000-0000-000000000004'::uuid) $$, 'pos_find_code finds a SKU');
select is_empty($$ select * from public.pos_find_code('a1000000-0000-0000-0000-000000000001', 'OLD') $$,
  'pos_find_code skips inactive products');
select is_empty($$ select * from public.pos_find_code('a1000000-0000-0000-0000-000000000001', '2000999050009') $$,
  'unknown PLU → nothing');
select results_eq($$ select variant_id from public.pos_variants('a1000000-0000-0000-0000-000000000001', 'كمون') $$,
  $$ values ('a5000000-0000-0000-0000-000000000004'::uuid) $$, 'pos_variants searches by name');
select results_eq($$ select count(*) from public.pos_variants('a1000000-0000-0000-0000-000000000001', null, 'ac000000-0000-0000-0000-000000000001') $$,
  $$ values (2::bigint) $$, 'pos_variants filters by category');
select results_eq($$ select on_hand from public.pos_variants('a1000000-0000-0000-0000-000000000001', 'PEPSI') $$,
  $$ values (-4::bigint) $$, 'pos_variants returns the branch stock (−3 − 1)');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is_empty($$ select * from public.pos_variants('a1000000-0000-0000-0000-000000000001') $$,
  'owner B sees nothing of org A through pos_variants');
select is_empty($$ select * from public.pos_find_code('a1000000-0000-0000-0000-000000000001', '12345670') $$,
  'owner B cannot look up org A codes');
select tests.logout();

-- ===========================================================================
-- Receipt numbers sent by the device (Phase 4 path)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000006',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":50}')) ->> 'receipt_number',
  'A1-R1-000050', 'a device-assigned seq is used');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000007',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000)) ->> 'receipt_number',
  'A1-R1-000051', 'the server continues after the highest seq');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":50}')) $$), 'receipt_number_taken', 'a used seq is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":0}')) $$), 'invalid_payload', 'seq must be positive');
select tests.logout();

-- ===========================================================================
-- Discounts and manager approvals (org limit: 10%)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000}]',
    '[{"method":"cash","amount":9000}]', 9000, '{"order_discount":{"kind":"percent","value":1000}}')) $$),
  'ok', 'cashier may give exactly the limit (10%)');
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d1',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900)) $$),
  'approval_required', 'a line discount above the limit needs approval');

select results_eq($$ select member_id from public.pos_approvers('a1000000-0000-0000-0000-000000000001') order by role $$,
  $$ values ('a0000000-0000-0000-0000-0000000000a1'::uuid), ('a0000000-0000-0000-0000-0000000000a4'::uuid) $$,
  'approvers: owner and the branch manager with PINs (not the manager without access)');

select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', 'c0000000-0000-4000-8000-0000000000d1',
    'a0000000-0000-0000-0000-0000000000a4', '9999', 1100) ->> 'reason', 'wrong_pin', 'wrong PIN is reported');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', 'c0000000-0000-4000-8000-0000000000d1',
    'a0000000-0000-0000-0000-0000000000a7', '4826', 1100) ->> 'reason', 'not_approver',
  'a manager without access to the branch cannot approve');

create temp table ap as
select (public.request_discount_approval('a1000000-0000-0000-0000-000000000001', 'c0000000-0000-4000-8000-0000000000d1',
    'a0000000-0000-0000-0000-0000000000a4', '1357', 1100) ->> 'approval_id')::uuid as id;
grant select on ap to authenticated;
select isnt((select id from ap), null, 'correct PIN returns an approval');
select tests.logout();
select is((select failed_attempts from public.member_pins where member_id = 'a0000000-0000-0000-0000-0000000000a4'), 0,
  'a correct PIN resets the failure counter');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d2',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900, jsonb_build_object('approval_id', (select id from ap)))) $$),
  'approval_required', 'an approval is bound to its cart');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d1',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900, jsonb_build_object('approval_id', (select id from ap)))) ->> 'total',
  '8900', 'approved discount goes through');
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d1',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900, jsonb_build_object('approval_id', (select id from ap)))) $$),
  'ok', 'a retry of the approved sale replays without needing the approval again');
select tests.logout();
select isnt((select used_at from public.discount_approvals where id = (select id from ap)), null, 'approval is consumed');
select is((select discount_approved_by from public.orders where client_uuid = 'c0000000-0000-4000-8000-0000000000d1'),
  '44444444-4444-4444-4444-444444444444'::uuid, 'order records who approved');

-- Too small, expired, reused
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table ap2 as
select (public.request_discount_approval('a1000000-0000-0000-0000-000000000001', 'c0000000-0000-4000-8000-0000000000d3',
    'a0000000-0000-0000-0000-0000000000a1', '2580', 500) ->> 'approval_id')::uuid as id;
grant select on ap2 to authenticated;
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d3',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900, jsonb_build_object('approval_id', (select id from ap2)))) $$),
  'approval_required', 'an approval for a smaller amount is not enough');
select tests.logout();
update public.discount_approvals set approved_amount = 5000, created_at = now() - interval '25 hours' where id = (select id from ap2);
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000d3',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000,"discount":{"kind":"amount","value":1100}}]',
    '[{"method":"cash","amount":8900}]', 8900, jsonb_build_object('approval_id', (select id from ap2)))) $$),
  'approval_required', 'an approval older than 24 h is refused');
select tests.logout();

-- Lockout after 5 wrong PINs
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'attempt 1');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'attempt 2');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'attempt 3');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'attempt 4');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'locked', 'attempt 5 locks the PIN');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '1357', 100) ->> 'reason', 'locked', 'even the right PIN is refused while locked');
select tests.logout();

-- Owners and managers never need an approval.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000}]',
    '[{"method":"cash","amount":5000}]', 5000, '{"order_discount":{"kind":"percent","value":5000}}')) $$),
  'ok', 'owner gives 50% without approval');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[]', 0, '{"order_discount":{"kind":"percent","value":10000}}')) $$),
  'ok', 'a 100% discount completes with no payments');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000}]',
    '[{"method":"cash","amount":1}]', 0, '{"order_discount":{"kind":"percent","value":10000}}')) $$),
  'payment_mismatch', 'a zero total takes no payments');
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":10,"unit_price":1000}]',
    '[{"method":"card","amount":7000}]', 7000, '{"order_discount":{"kind":"amount","value":3000}}')) $$),
  'ok', 'manager gives 30% without approval');
select tests.logout();

-- ===========================================================================
-- PINs
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '1234', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin',
  'cashiers may set a PIN (Phase 4), with the same strength rules');
select throws_ok($$ select pin_hash from public.member_pins $$, '42501', null, 'PIN hashes are not readable');
select is((select count(*) from public.member_pins), 0::bigint, 'cashier sees no PIN rows');
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '1234', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', '1234 is too weak');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '777777', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', '777777 is too weak');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '345678', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', '345678 is too weak');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '12a456', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', 'digits only');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '4826', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', 'a 4-digit PIN is refused (6 digits for everyone)');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '48261', tests.test_secret(), tests.test_wrapped()) $$), 'weak_pin', 'so is a 5-digit one');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '482613', tests.test_secret(), tests.test_wrapped()) $$), 'ok', 'manager sets a PIN');
select throws_ok($$ select pin_hash from public.member_pins $$, '42501', null, 'not even their own hash');
select results_eq($$ select member_id, failed_attempts, locked_until from public.member_pins $$,
  $$ values ('a0000000-0000-0000-0000-0000000000a4'::uuid, 0, null::timestamptz) $$,
  'manager sees only their own PIN status; setting it clears the lock');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '482613', tests.test_secret(), tests.test_wrapped()) $$), 'not_allowed',
  'owner B cannot set a PIN in org A');
select is(tests.hint_of($$ select public.pos_approvers('a1000000-0000-0000-0000-000000000001') $$), 'not_allowed',
  'owner B cannot list org A approvers');
select is(tests.hint_of($$ select public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '2580', 100) $$), 'not_allowed', 'owner B cannot request approvals in org A');
select tests.logout();

-- ===========================================================================
-- Shifts
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.open_shift('a1e00000-0000-0000-0000-000000000001', 10000), 'a5f00000-0000-0000-0000-000000000001'::uuid,
  'open_shift returns the shift already open on the register');
create temp table s2 as select public.open_shift('a1e00000-0000-0000-0000-000000000002', 20000, 'c0000000-0000-4000-8000-0000000000e1') as id;
grant select on s2 to authenticated;
select is(public.open_shift('a1e00000-0000-0000-0000-000000000002', 20000, 'c0000000-0000-4000-8000-0000000000e1'),
  (select id from s2), 'open_shift is idempotent on client_uuid');
select is(public.open_shift('a1e00000-0000-0000-0000-000000000002', 5), (select id from s2),
  'a second open on the same register returns the open shift');
select results_eq($$ select opening_cash, opened_by, status::text from public.shifts where id = (select id from s2) $$,
  $$ values (20000::bigint, '33333333-3333-3333-3333-333333333333'::uuid, 'open') $$, 'shift opened by the cashier with the opening cash');
select is(tests.hint_of($$ select public.open_shift('a1e00000-0000-0000-0000-000000000002', -1) $$), 'invalid_amount',
  'negative opening cash is refused');
select is(tests.hint_of($$ select public.open_shift('a2e00000-0000-0000-0000-000000000002', 0) $$), 'register_unavailable',
  'cashier cannot open a shift in another branch');
select is(tests.hint_of($$ select public.open_shift('a1e00000-0000-0000-0000-000000000003', 0) $$), 'register_unavailable',
  'an inactive register cannot open a shift');
select is(tests.hint_of($$ select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, 'c0000000-0000-4000-8000-0000000000e1') $$),
  'duplicate_request', 'a shift key cannot be reused on another register');
select tests.logout();

-- ===========================================================================
-- Access control
-- ===========================================================================
select tests.login_as('66666666-6666-6666-6666-666666666666');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000)) $$), 'not_allowed', 'a user with no org cannot sell');
select is(tests.hint_of($$ select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0) $$), 'register_unavailable',
  'a user with no org cannot open shifts');
select tests.logout();

select tests.login_as('55555555-5555-5555-5555-555555555555', 'aal2');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000)) $$), 'not_allowed', 'super admin reads but never writes sales');
select cmp_ok((select count(*) from public.orders where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
  'super admin can read org A orders');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000)) $$), 'not_allowed', 'owner B cannot sell in org A');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.update_count('register_counters', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot rewrite receipt counters');
select is(tests.update_count('discount_approvals', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'cashier cannot edit approvals');
select throws_ok($$ insert into public.discount_approvals (org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
          '33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111', 100000, now() + interval '1 hour') $$,
  '42501', null, 'cashier cannot forge an approval');
select throws_ok($$ insert into public.member_pins (member_id, org_id, pin_hash)
  values ('a0000000-0000-0000-0000-0000000000a3', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x') $$,
  '42501', null, 'cashier cannot give themself a PIN');
select tests.logout();

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.update_count('register_counters', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'even the owner cannot rewrite receipt counters');
select tests.logout();

select ok(not has_function_privilege('anon', 'public.complete_order(jsonb)', 'execute'), 'anon cannot complete orders');
select ok(not has_function_privilege('anon', 'public.open_shift(uuid, bigint, uuid, uuid, jsonb)', 'execute'), 'anon cannot open shifts');
select ok(not has_function_privilege('anon', 'public.request_discount_approval(uuid, uuid, uuid, text, bigint)', 'execute'),
  'anon cannot request approvals');
select ok(not has_function_privilege('anon', 'public.pos_variants(uuid, text, uuid, integer, integer)', 'execute'),
  'anon cannot read POS variants');

-- ===========================================================================
-- Review regressions (0013)
-- ===========================================================================
-- Receipt numbers: a device seq is bounded, and numbers are never truncated.
select is(private.receipt_number('MAIN', 'R1', 42), 'MAIN-R1-000042', 'seq is padded to 6 digits');
select is(private.receipt_number('MAIN', 'R1', 1000000), 'MAIN-R1-1000000', 'seq 1,000,000 is not truncated');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":9223372036854775807}')) $$),
  'invalid_payload', 'a huge device seq is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":20000}')) $$),
  'invalid_payload', 'a device seq more than 10,000 ahead of the counter is refused');
select is(tests.hint_of($$ select public.complete_order(tests.payload(gen_random_uuid(),
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"receipt_seq":"60"}')) $$),
  'invalid_payload', 'a device seq must be a JSON number');

-- A key reused for a different cart is refused (no silent replay of the old sale).
select is(tests.hint_of($$ select public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000},
      {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":4,"unit_price":1000},
      {"variant_id":"a5000000-0000-0000-0000-000000000003","quantity":1,"unit_price":250}]',
    '[{"method":"cash","amount":16250}]', 16250)) $$),
  'replay_mismatch', 'an edited cart replaying a completed key is refused');
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000},
      {"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000},
      {"variant_id":"a5000000-0000-0000-0000-000000000003","quantity":1,"unit_price":250}]',
    '[{"method":"card","amount":15250}]', 15250)) ->> 'replayed', 'true',
  'the same goods with different tenders still replay (payments were already recorded)');

-- Device time is kept only when plausible.
select is(public.complete_order(tests.payload('c0000000-0000-4000-8000-0000000000f1',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000}]',
    '[{"method":"cash","amount":1000}]', 1000, '{"client_created_at":"2020-01-01T00:00:00Z"}')) ->> 'replayed', 'false',
  'a sale with an implausible device time still completes');
select tests.logout();
select is((select client_created_at from public.orders where client_uuid = 'c0000000-0000-4000-8000-0000000000f1'),
  null::timestamptz, '... but the device time is dropped');

-- Completed sales are immutable through the API, even for owners and managers.
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.update_count('orders', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'manager cannot edit orders');
select is(tests.update_count('order_items', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'manager cannot edit order lines');
select is(tests.update_count('payments', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'manager cannot edit payments');
select tests.logout();
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.update_count('orders', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'owner cannot edit orders');
select tests.logout();

-- Approvers are listed by name or role, never by email.
update public.profiles set full_name = null where id = '11111111-1111-1111-1111-111111111111';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select results_eq($$ select full_name, role::text from public.pos_approvers('a1000000-0000-0000-0000-000000000001')
    where member_id = 'a0000000-0000-0000-0000-0000000000a1' $$,
  $$ values (null::text, 'owner') $$, 'an approver without a name is shown by role (no email)');

-- PIN throttling: the cashier has 6 failures this hour; 4 more hit the per-requester cap.
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 7');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 8');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 9');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 10');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '2580', 100) ->> 'reason', 'too_many_attempts',
  'after 10 wrong PINs in an hour the cashier is refused, even with the right PIN');
select tests.logout();
select is((select count(*) from public.audit_log where action = 'pin.failed'
           and actor_id = '33333333-3333-3333-3333-333333333333'), 10::bigint, 'every wrong PIN is audited');
select is((select failed_attempts from public.member_pins where member_id = 'a0000000-0000-0000-0000-0000000000a1'),
  4, 'the owner''s PIN is not locked by those 4');

-- The lock grows with failures instead of resetting: 10 failures → 30 minutes.
update public.member_pins set failed_attempts = 5, locked_until = now() - interval '1 second'
  where member_id = 'a0000000-0000-0000-0000-0000000000a4';
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 6 after the first lock');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 7');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 8');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'wrong_pin', 'failure 9');
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a4', '0000', 100) ->> 'reason', 'locked', 'failure 10 locks again');
select tests.logout();
select ok((select locked_until > now() + interval '25 minutes' from public.member_pins
           where member_id = 'a0000000-0000-0000-0000-0000000000a4'), 'the second lock lasts 30 minutes');

-- Scale PLUs: saved by save_product, unique as numbers, archived variants don't match labels.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select lives_ok($$ select public.save_product('ab000000-0000-0000-0000-000000000001',
    '{"org_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","name_ar":"لوز","category_id":"ac000000-0000-0000-0000-000000000001"}',
    '[{"id":"a5000000-0000-0000-0000-000000000001","sell_by":"weight","price_per_kg":48000,"cost":38000,"scale_plu":"77"}]') $$,
  'save_product saves a PLU');
select is((select scale_plu from public.product_variants where id = 'a5000000-0000-0000-0000-000000000001'), '77', 'PLU stored');
select lives_ok($$ select public.save_product('ab000000-0000-0000-0000-000000000001',
    '{"org_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","name_ar":"لوز","category_id":"ac000000-0000-0000-0000-000000000001"}',
    '[{"id":"a5000000-0000-0000-0000-000000000001","sell_by":"weight","price_per_kg":48000,"cost":38000}]') $$,
  'save_product without the key');
select is((select scale_plu from public.product_variants where id = 'a5000000-0000-0000-0000-000000000001'), '77',
  '... keeps the PLU');
select throws_ok($$ update public.product_variants set scale_plu = '0123' where id = 'a5000000-0000-0000-0000-000000000001' $$,
  '23505', null, '"0123" collides with PLU "123"');
update public.product_variants set is_active = false where id = 'a5000000-0000-0000-0000-000000000004';
select is_empty($$ select * from public.pos_find_code('a1000000-0000-0000-0000-000000000001', '2000123050003') $$,
  'a label of an archived variant matches nothing');
select tests.logout();

select * from finish();
rollback;
