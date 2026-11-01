-- Phase 5 shifts and cash: blind count, the drawer math in piasters, variance approvals, drawer
-- ownership (handover), cash movements against the permission matrix, receipt photos, X/Z data.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

create function tests.movement_id(p_client uuid) returns uuid language sql security definer as $$
  select id from public.cash_movements where client_uuid = p_client;
$$;
grant execute on all functions in schema tests to authenticated;

-- ===========================================================================
-- Denominations and the count
-- ===========================================================================
-- Same vectors as tests/unit/shift-math.test.ts.
select is(private.counted_cash('{"20000":3,"1000":1}'), 61000::bigint, 'count: 3 × 200 + 10 EGP');
select is(private.counted_cash('{"20000":1,"1000":4,"100":4,"25":1}'), 24425::bigint, 'count with a 25-piaster coin');
select is(private.counted_cash('{"50":3,"25":2}'), 200::bigint, 'coins only');
select is(private.counted_cash('{}'), 0::bigint, 'an empty drawer counts 0');
select is(private.counted_cash('{"300":1}'), null, 'no 3 EGP note');
select is(private.counted_cash('{"100":-1}'), null, 'no negative counts');
select is(private.counted_cash('{"100":1.5}'), null, 'no fractional counts');
select is(private.breakdown_digest('{"100":4,"20000":1,"25":1}'), '20000:1;100:4;25:1', 'digest: largest note first');

-- ===========================================================================
-- Close the fixture shift: 500 opening + 120 cash sale − 10 pay-out = 610 EGP expected
-- ===========================================================================
select is((private.shift_totals('a5f00000-0000-0000-0000-000000000001') ->> 'expected_cash')::bigint, 61000::bigint,
  'expected = opening + cash sales − pay-outs, from the ledgers');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000001',
    'a5f00000-0000-0000-0000-000000000001', '{"300":1}', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'invalid_payload', 'a breakdown with an unknown note is refused');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000001',
    'a5f00000-0000-0000-0000-000000000001', '{"20000":3,"1000":1}', 'a0000000-0000-0000-0000-0000000000a7')
    || '{"member_proof":"00"}') $$),
  'bad_proof', 'a close signed as another member with a forged signature is refused');
select results_eq($$ select r ->> 'variance', r ->> 'variance_status', r ->> 'expected_cash'
    from public.close_shift(tests.close('c5000000-0000-4000-8000-000000000001', 'a5f00000-0000-0000-0000-000000000001',
      '{"20000":3,"1000":1}', 'a0000000-0000-0000-0000-0000000000a3')) r $$,
  $$ values ('0', 'ok', '61000') $$, 'an exact count closes with no variance');
select is((public.close_shift(tests.close('c5000000-0000-4000-8000-000000000001', 'a5f00000-0000-0000-0000-000000000001',
    '{"20000":3,"1000":1}', 'a0000000-0000-0000-0000-0000000000a3')) ->> 'replayed')::boolean, true,
  'sending the same close again is a replay');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000002',
    'a5f00000-0000-0000-0000-000000000001', '{"20000":3}', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'already_closed', 'a second, different close is refused');
select results_eq($$ select status::text, counted_cash, expected_cash, cash_difference, closed_by from public.shifts
    where id = 'a5f00000-0000-0000-0000-000000000001' $$,
  $$ values ('closed', 61000::bigint, 61000::bigint, 0::bigint, '33333333-3333-3333-3333-333333333333'::uuid) $$,
  'the shift row holds the count, the server''s expected cash and the closer');

-- ===========================================================================
-- Shift 2: every kind of money in the drawer
--   opening 200 + cash sale 10 (paid 20, change 10) − cash refund 10 + pay-in 50 − pay-out 3 − expense 2.50
--   = 244.50 EGP; a card sale of 20 EGP never touches the drawer
-- ===========================================================================
select is(public.open_shift('a1e00000-0000-0000-0000-000000000001', 20000, null, 'a5f20000-0000-0000-0000-000000000002'),
  'a5f20000-0000-0000-0000-000000000002'::uuid, 'the cashier opens a drawer on R1');
select is(public.complete_order(tests.sale('c5100000-0000-4000-8000-000000000001', 1, 'a5f20000-0000-0000-0000-000000000002',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000,"tendered":2000}]', 'a0000000-0000-0000-0000-0000000000a3')) ->> 'receipt_number',
  'A1-R1-000001', 'cash sale with change');
select lives_ok($$ select public.complete_order(tests.sale('c5100000-0000-4000-8000-000000000002', 2, 'a5f20000-0000-0000-0000-000000000002',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]', 2000,
    '[{"method":"card","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$, 'card sale');
select tests.logout();
-- Refunds need an approval for cashiers by default: allowed here (tested in 13_returns).
select tests.set_perm('cashier', 'refund', 'allow');
select tests.set_perm('cashier', 'refund_limit', null);
select tests.login_as('33333333-3333-3333-3333-333333333333');
select lives_ok($$ select public.complete_return(tests.ret('c5200000-0000-4000-8000-000000000001', 1,
    'a5f20000-0000-0000-0000-000000000002', 'c5100000-0000-4000-8000-000000000001',
    format('[{"order_item_id":"%s","quantity":1}]', (select id from public.order_items where order_id =
      (select id from public.orders where client_uuid = 'c5100000-0000-4000-8000-000000000001')))::jsonb,
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$, 'cash refund');
select lives_ok($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000001',
    'a5f20000-0000-0000-0000-000000000002', 'pay_in', 5000, 'a0000000-0000-0000-0000-0000000000a3')) $$, 'pay-in 50 EGP');
select lives_ok($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000002',
    'a5f20000-0000-0000-0000-000000000002', 'pay_out', 300, 'a0000000-0000-0000-0000-0000000000a3')) $$, 'pay-out 3 EGP');
select lives_ok($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000003',
    'a5f20000-0000-0000-0000-000000000002', 'expense', 250, 'a0000000-0000-0000-0000-0000000000a3')) $$, 'expense 2.50 EGP');
select tests.logout();

select results_eq($$ select (t ->> 'cash_sales')::bigint, (t ->> 'cash_refunds')::bigint, (t ->> 'pay_ins')::bigint,
      (t ->> 'pay_outs')::bigint, (t ->> 'expenses')::bigint, (t ->> 'expected_cash')::bigint,
      (t -> 'sales_by_method' ->> 'card')::bigint
    from private.shift_totals('a5f20000-0000-0000-0000-000000000002') t $$,
  $$ values (1000::bigint, 1000::bigint, 5000::bigint, 300::bigint, 250::bigint, 24450::bigint, 2000::bigint) $$,
  'drawer math in piasters: change excluded, card excluded, every movement counted');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select results_eq($$ select r ->> 'counted_cash', r ->> 'variance', r ->> 'variance_status'
    from public.close_shift(tests.close('c5000000-0000-4000-8000-000000000003', 'a5f20000-0000-0000-0000-000000000002',
      '{"20000":1,"1000":4,"100":4,"25":1}', 'a0000000-0000-0000-0000-0000000000a3',
      '{"terminal_totals":{"card":2000}}')) r $$,
  $$ values ('24425', '-25', 'ok') $$, 'a 25-piaster short count is within the threshold');
select is((select terminal_totals from public.shifts where id = 'a5f20000-0000-0000-0000-000000000002'), '{"card":2000}'::jsonb,
  'the terminal totals the cashier typed are kept');

-- ===========================================================================
-- Shift 3: over by 30 EGP (> 20 EGP threshold), no approval → closes pending, approved later
-- ===========================================================================
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5f30000-0000-0000-0000-000000000003');
select results_eq($$ select r ->> 'variance', r ->> 'variance_status'
    from public.close_shift(tests.close('c5000000-0000-4000-8000-000000000004', 'a5f30000-0000-0000-0000-000000000003',
      '{"1000":3}', 'a0000000-0000-0000-0000-0000000000a3')) r $$,
  $$ values ('3000', 'pending') $$, 'a variance above the threshold without approval closes as pending');
select is(tests.flag_kinds('shift_id', 'a5f30000-0000-0000-0000-000000000003'), '{variance_pending}',
  'managers get a variance_pending flag');
select is(tests.hint_of($$ select public.approve_shift_variance('a5f30000-0000-0000-0000-000000000003',
    'a0000000-0000-0000-0000-0000000000a4', '135792') $$), 'not_allowed', 'a cashier cannot approve a variance');
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.approve_shift_variance('a5f30000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-0000000000a4', '000000') ->> 'reason',
  'wrong_pin', 'a wrong PIN does not approve');
select is(public.approve_shift_variance('a5f30000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-0000000000a4', '135792') ->> 'ok',
  'true', 'the manager approves with their PIN');
select is(tests.hint_of($$ select public.approve_shift_variance('a5f30000-0000-0000-0000-000000000003',
    'a0000000-0000-0000-0000-0000000000a4', '135792') $$), 'not_pending', 'it can''t be approved twice');
select tests.logout();
select is((select variance_status || ':' || variance_approved_by from public.shifts where id = 'a5f30000-0000-0000-0000-000000000003'),
  'approved:44444444-4444-4444-4444-444444444444', 'the shift records who approved');
select is((select count(*) from public.audit_log where action = 'shift.variance_approved'), 1::bigint, 'the approval is audited');

-- ===========================================================================
-- Shifts 4 and 5: short by 40 EGP; an approval signed on the till must cover the variance
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 10000, null, 'a5f40000-0000-0000-0000-000000000004');
select is(public.close_shift(tests.close('c5000000-0000-4000-8000-000000000005', 'a5f40000-0000-0000-0000-000000000004',
    '{"5000":1,"1000":1}', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('variance', 'c5000000-0000-4000-8000-000000000005', 3000,
                                                  'a0000000-0000-0000-0000-0000000000a4')))) ->> 'variance_status',
  'pending', 'an approval for less than the variance leaves it pending');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 10000, null, 'a5f50000-0000-0000-0000-000000000005');
select is(public.close_shift(tests.close('c5000000-0000-4000-8000-000000000006', 'a5f50000-0000-0000-0000-000000000005',
    '{"5000":1,"1000":1}', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('variance', 'c5000000-0000-4000-8000-000000000006', 4000,
                                                  'a0000000-0000-0000-0000-0000000000a3')))) ->> 'variance_status',
  'pending', 'a cashier cannot approve their own variance');
select tests.logout();
select is((select variance_status from public.shifts where id = 'a5f50000-0000-0000-0000-000000000005'), 'pending',
  'still pending');

-- Shift 6: a signed manager approval that covers it.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 10000, null, 'a5f60000-0000-0000-0000-000000000006');
select is(public.close_shift(tests.close('c5000000-0000-4000-8000-000000000007', 'a5f60000-0000-0000-0000-000000000006',
    '{"5000":1,"1000":1}', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('variance', 'c5000000-0000-4000-8000-000000000007', 4000,
                                                  'a0000000-0000-0000-0000-0000000000a4')))) ->> 'variance_status',
  'approved', 'a manager''s signed approval covering the variance approves it');

-- ===========================================================================
-- Shift 7: a drawer paid out below zero; cash movement limits and permissions
-- ===========================================================================
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5f70000-0000-0000-0000-000000000007');
select lives_ok($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000010',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 500, 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'pay-out from an empty drawer');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000011',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 25000, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'a cashier''s pay-out above 200 EGP needs an approval');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000011',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 25000, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('cash_movement', 'c5300000-0000-4000-8000-000000000011', 20000,
                                                  'a0000000-0000-0000-0000-0000000000a4')))) $$),
  'approval_required', 'an approval for a smaller amount does not cover it');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000011',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 25000, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('refund', 'c5300000-0000-4000-8000-000000000011', 25000,
                                                  'a0000000-0000-0000-0000-0000000000a4')))) $$),
  'approval_required', 'an approval signed for another kind does not cover it');
select lives_ok($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000011',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 25000, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', tests.approval('cash_movement', 'c5300000-0000-4000-8000-000000000011', 25000,
                                                  'a0000000-0000-0000-0000-0000000000a4')))) $$,
  'with a manager''s signed approval it goes through');
select is((select approved_by from public.cash_movements where client_uuid = 'c5300000-0000-4000-8000-000000000011'),
  '44444444-4444-4444-4444-444444444444'::uuid, 'the movement records its approver');
select is(public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000010',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 500, 'a0000000-0000-0000-0000-0000000000a3')) ->> 'replayed',
  'true', 'a movement sent twice is recorded once');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000010',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 600, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'replay_mismatch', 'the same key with another amount is refused');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000012',
    'a5f70000-0000-0000-0000-000000000007', 'pay_out', 0, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'invalid_payload', 'a zero movement is refused');
select tests.logout();
select tests.set_perm('cashier', 'cash_movement', 'deny');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000013',
    'a5f70000-0000-0000-0000-000000000007', 'pay_in', 100, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'not_permitted', 'with cash_movement = never, the database refuses it');
select tests.logout();
select tests.set_perm('cashier', 'cash_movement', 'allow');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((public.close_shift(tests.close('c5000000-0000-4000-8000-000000000008', 'a5f70000-0000-0000-0000-000000000007',
    '{}', 'a0000000-0000-0000-0000-0000000000a3')) ->> 'expected_cash')::bigint, -25500::bigint,
  'expected cash can be below zero (the drawer was paid out more than it took)');
select is((select cash_difference from public.shifts where id = 'a5f70000-0000-0000-0000-000000000007'), 25500::bigint,
  'variance = counted − expected');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000014',
    'a5f70000-0000-0000-0000-000000000007', 'pay_in', 100, 'a0000000-0000-0000-0000-0000000000a3')
    - 'device_id') $$),
  'shift_not_open', 'online, a closed shift takes no movement');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000014',
    'a5f70000-0000-0000-0000-000000000007', 'pay_in', 100, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'ok', 'from the device (made before the close) it is recorded');
select is(tests.flag_kinds('cash_movement_id', (select id from public.cash_movements
    where client_uuid = 'c5300000-0000-4000-8000-000000000014')), '{late_shift}', 'and flagged late_shift');

-- ===========================================================================
-- Drawer ownership: one shift = one cashier
-- ===========================================================================
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5f80000-0000-0000-0000-000000000008');
select tests.logout();
select is((select cashier_member_id from public.shifts where id = 'a5f80000-0000-0000-0000-000000000008'),
  'a0000000-0000-0000-0000-0000000000a3'::uuid, 'the opener owns the drawer');
select tests.login_as('77777777-7777-7777-7777-777777777777');
select is(tests.hint_of($$ select public.complete_order(tests.sale('c5100000-0000-4000-8000-000000000010', 10,
    'a5f80000-0000-0000-0000-000000000008',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a7') - 'device_id') $$),
  'drawer_handover', 'another cashier cannot sell on someone else''s drawer online');
select lives_ok($$ select public.complete_order(tests.sale('c5100000-0000-4000-8000-000000000010', 10,
    'a5f80000-0000-0000-0000-000000000008',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a7', '{"offline":true}')) $$,
  'sold offline (it already happened), it is recorded');
select is((select array_agg(f.kind) from public.sync_flags f join public.orders o on o.id = f.order_id
           where o.client_uuid = 'c5100000-0000-4000-8000-000000000010'), '{other_cashier}', 'and flagged other_cashier');
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select lives_ok($$ select public.complete_order(tests.sale('c5100000-0000-4000-8000-000000000011', 11,
    'a5f80000-0000-0000-0000-000000000008',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a4')) $$,
  'a manager can ring up on the cashier''s drawer');
select tests.logout();
select tests.login_as('77777777-7777-7777-7777-777777777777');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000009',
    'a5f80000-0000-0000-0000-000000000008', '{"1000":2}', 'a0000000-0000-0000-0000-0000000000a7') - 'device_id') $$),
  'drawer_handover', 'another cashier cannot close a colleague''s drawer from anywhere but that till');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000009',
    'a5f80000-0000-0000-0000-000000000008', '{"1000":2}', 'a0000000-0000-0000-0000-0000000000a7')
    || '{"register_id":"a1e00000-0000-0000-0000-000000000002"}') $$),
  'not_allowed', 'a close naming another register is refused');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c5300000-0000-4000-8000-000000000020',
    'a5f80000-0000-0000-0000-000000000008', 'pay_out', 100, 'a0000000-0000-0000-0000-0000000000a7') - 'device_id') $$),
  'drawer_handover', 'nor take cash out of it online');
select lives_ok($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-000000000009', 'a5f80000-0000-0000-0000-000000000008',
    '{"1000":2}', 'a0000000-0000-0000-0000-0000000000a7')) $$,
  'another cashier can count a drawer whose owner left');
select is(tests.flag_kinds('shift_id', 'a5f80000-0000-0000-0000-000000000008'), '{closed_by_other,other_cashier}',
  'and managers see closed_by_other (next to the other_cashier sale)');
select tests.logout();

-- ===========================================================================
-- Z-report numbers: per register, the device's own, never refused
-- ===========================================================================
select is((select z_number from public.shifts where id = 'a5f00000-0000-0000-0000-000000000001'), 'A1-R1-Z000001',
  'a close without a device number gets the next Z number');
select is((select z_number from public.shifts where id = 'a5f20000-0000-0000-0000-000000000002'), 'A1-R1-Z000002',
  'Z numbers count up per register');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5f90000-0000-0000-0000-000000000009');
select is(public.close_shift(tests.close('c5000000-0000-4000-8000-000000000010', 'a5f90000-0000-0000-0000-000000000009',
    '{}', 'a0000000-0000-0000-0000-0000000000a3', '{"z_seq":50}')) ->> 'z_number', 'A1-R1-Z000050',
  'the device''s Z number is kept');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5fa0000-0000-0000-0000-00000000000a');
select is(public.close_shift(tests.close('c5000000-0000-4000-8000-000000000011', 'a5fa0000-0000-0000-0000-00000000000a',
    '{}', 'a0000000-0000-0000-0000-0000000000a3', '{"z_seq":50}')) ->> 'z_number', 'A1-R1-Z000051',
  'a Z number the register already has (two devices) becomes the next one');
select tests.logout();
select is(tests.flag_kinds('shift_id', 'a5fa0000-0000-0000-0000-00000000000a'), '{receipt_number_conflict}',
  'and is flagged');
select is((select last_z_seq from public.register_counters where register_id = 'a1e00000-0000-0000-0000-000000000001'), 51::bigint,
  'the register''s Z counter follows');

-- ===========================================================================
-- Direct writes, photos, reports
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select throws_ok($$ insert into public.cash_movements (org_id, store_id, register_id, shift_id, client_uuid, kind, amount,
    reason, member_id, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001',
          'a5f80000-0000-0000-0000-000000000008', gen_random_uuid(), 'pay_in', 1, 'x', 'a0000000-0000-0000-0000-0000000000a1',
          '11111111-1111-1111-1111-111111111111') $$,
  '42501', null, 'even the owner cannot insert cash movements directly');
select is(tests.update_count('cash_movements', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'nobody can update cash movements directly');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select tests.logout();
select tests.login_as('77777777-7777-7777-7777-777777777777');
select is(tests.hint_of(format($$ select public.attach_cash_movement_photo('%1$s',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/a1000000-0000-0000-0000-000000000001/cash/%1$s.webp') $$,
    tests.movement_id('c5300000-0000-4000-8000-000000000010'))),
  'not_allowed', 'another cashier cannot attach a photo to someone else''s movement');
select ok(not private.can_upload_cash_photo(format('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/a1000000-0000-0000-0000-000000000001/cash/%s.webp',
    tests.movement_id('c5300000-0000-4000-8000-000000000010'))),
  'nor upload one for it');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select ok(private.can_upload_cash_photo(format('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/a1000000-0000-0000-0000-000000000001/cash/%s.webp',
    (select id from public.cash_movements where client_uuid = 'c5300000-0000-4000-8000-000000000010'))),
  'the cashier who recorded it can upload its photo');
select is((select count(*) from public.payments), 0::bigint, 'cashiers cannot read payments (blind count)');
select is(tests.hint_of(format($$ select public.attach_cash_movement_photo('%s', 'x/y.webp') $$,
    (select id from public.cash_movements where client_uuid = 'c5300000-0000-4000-8000-000000000010'))),
  'not_allowed', 'a photo path outside the movement''s folder is refused');
select is(tests.hint_of(format($$ select public.attach_cash_movement_photo('%1$s',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/a1000000-0000-0000-0000-000000000001/cash/%1$s.webp') $$,
    (select id from public.cash_movements where client_uuid = 'c5300000-0000-4000-8000-000000000010'))),
  'ok', 'the receipt photo is linked once');
select is(tests.hint_of(format($$ select public.attach_cash_movement_photo('%1$s',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/a1000000-0000-0000-0000-000000000001/cash/%1$s.webp') $$,
    (select id from public.cash_movements where client_uuid = 'c5300000-0000-4000-8000-000000000010'))),
  'not_allowed', 'and never replaced');
select is(tests.hint_of($$ select public.shift_report('a5f20000-0000-0000-0000-000000000002') $$), 'not_permitted',
  'a cashier who may not see shift totals cannot read the report');
select tests.logout();
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is((public.shift_report('a5f20000-0000-0000-0000-000000000002') -> 'totals' ->> 'expected_cash')::bigint, 24450::bigint,
  'a manager reads the Z data the server snapshotted at close');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.shift_report('a5f20000-0000-0000-0000-000000000002') $$), 'not_allowed',
  'another org cannot read it');
select is(tests.hint_of($$ select public.close_shift(tests.close('c5000000-0000-4000-8000-0000000000b1',
    'a5f80000-0000-0000-0000-000000000008', '{}', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'not_allowed', 'another org cannot close it');
select tests.logout();

select ok(not has_function_privilege('anon', 'public.close_shift(jsonb)', 'execute'), 'anon cannot close shifts');
select ok(not has_function_privilege('anon', 'public.record_cash_movement(jsonb)', 'execute'), 'anon cannot move cash');

select * from finish();
rollback;
