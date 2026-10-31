-- Phase 5 permissions: the matrix is enforced by the database (not the UI), the owner edits it,
-- approvals online and signed on the till, discount limits per role, price overrides, drawer
-- events, loss prevention, the audit viewer, and sync failures of every outbox kind.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

-- ===========================================================================
-- The matrix
-- ===========================================================================
select results_eq($$ select role::text, refund::text, price_override::text, view_shift_totals::text, max_discount_bp
    from public.role_permissions where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' order by role desc $$,
  $$ values ('owner', 'allow', 'allow', 'allow', 10000), ('manager', 'allow', 'allow', 'allow', 10000),
            ('cashier', 'approve', 'deny', 'deny', 1000) $$,
  'every org gets the default matrix');
select throws_ok($$ update public.role_permissions set refund = 'deny'
    where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and role = 'owner' $$,
  '23514', null, 'the owner row is fixed at full rights, even for postgres');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((select count(*) from public.role_permissions), 3::bigint, 'members read their org''s matrix');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"refund":"allow"}}', '{}') $$), 'not_allowed', 'a cashier cannot change permissions');
select is(tests.update_count('role_permissions', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'nor update the table');
select tests.logout();

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"refund":"allow"}}', '{}') $$), 'not_allowed', 'a manager cannot change permissions');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"refund":"allow"}}', '{}') $$), 'not_allowed', 'another org''s owner cannot either');
select is((select count(*) from public.role_permissions where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'or even read it');
select tests.logout();

select tests.login_as('11111111-1111-1111-1111-111111111111');
select throws_ok($$ insert into public.role_permissions (org_id, role) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'cashier') $$,
  '42501', null, 'even the owner writes only through save_permissions');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"owner":{"refund":"deny"}}', '{}') $$), 'invalid_payload', 'the owner row is not editable');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"refund":"maybe"}}', '{}') $$), 'invalid_payload', 'an unknown level is refused');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"max_discount_bp":20000}}', '{}') $$), 'invalid_payload', 'a discount above 100% is refused');
select is(tests.hint_of($$ select public.save_permissions('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '{"cashier":{"no_sale":"deny","cash_movement_limit":5000},"manager":{"price_override":"approve"}}',
    '{"shift_variance_threshold":1000,"return_window_days":7}') $$), 'ok', 'the owner saves the matrix and settings');
select tests.logout();
select results_eq($$ select r.no_sale::text, r.cash_movement_limit, o.shift_variance_threshold, o.return_window_days
    from public.role_permissions r join public.organizations o on o.id = r.org_id
    where r.org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and r.role = 'cashier' $$,
  $$ values ('deny', 5000::bigint, 1000::bigint, 7) $$, 'saved');
select ok((select count(*) from public.audit_log where entity = 'role_permissions' and action = 'update') >= 2,
  'every change to the matrix is audited');

-- ===========================================================================
-- Online approvals (server PIN check)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select public.open_shift('a1e00000-0000-0000-0000-000000000001', 0, null, 'a5f00000-0000-0000-0000-000000000001');
select is(public.request_approval('a1000000-0000-0000-0000-000000000001', 'cash_movement',
    'c7000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a4', '000000', 9000) ->> 'reason',
  'wrong_pin', 'a wrong PIN gives no approval');
create temp table appr as select public.request_approval('a1000000-0000-0000-0000-000000000001', 'cash_movement',
    'c7000000-0000-4000-8000-000000000001', 'a0000000-0000-0000-0000-0000000000a4', '135792', 9000) ->> 'approval_id' as id;
select isnt((select id from appr), null, 'the manager''s PIN gives an approval id');
select is(tests.hint_of($$ select public.record_cash_movement(tests.cash('c7000000-0000-4000-8000-000000000001',
    'a5f00000-0000-0000-0000-000000000001', 'pay_out', 9000, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'above the cashier''s 50 EGP limit an approval is needed');
select is(tests.hint_of(format($$ select public.record_cash_movement(tests.cash('c7000000-0000-4000-8000-000000000001',
    'a5f00000-0000-0000-0000-000000000001', 'pay_out', 9000, 'a0000000-0000-0000-0000-0000000000a3',
    '{"approval_id":"%s"}')) $$, (select id from appr))), 'ok', 'the online approval covers it');
select is(tests.hint_of(format($$ select public.record_cash_movement(tests.cash('c7000000-0000-4000-8000-000000000002',
    'a5f00000-0000-0000-0000-000000000001', 'pay_out', 9000, 'a0000000-0000-0000-0000-0000000000a3',
    '{"approval_id":"%s"}')) $$, (select id from appr))), 'approval_required', 'an approval is used once, for its subject');
select is(public.request_approval('a1000000-0000-0000-0000-000000000001', 'price_override',
    'c7000000-0000-4000-8000-000000000003', 'a0000000-0000-0000-0000-0000000000a4', '135792', 0) ->> 'reason',
  'not_approver', 'a manager can''t approve what their own role needs approval for');
select is(public.request_approval('a1000000-0000-0000-0000-000000000001', 'price_override',
    'c7000000-0000-4000-8000-000000000003', 'a0000000-0000-0000-0000-0000000000a1', '258046', 0) ->> 'ok',
  'true', 'the owner can');
select tests.logout();

-- ===========================================================================
-- Discount limit per role, price override
-- ===========================================================================
create function tests.dsale(p_client uuid, p_seq bigint, p_line jsonb, p_total bigint, p_member uuid, p_extra jsonb default '{}')
returns jsonb language sql as $$
  select tests.sale(p_client, p_seq, 'a5f00000-0000-0000-0000-000000000001', jsonb_build_array(p_line), p_total,
                    jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', p_total)), p_member, p_extra);
$$;
grant execute on all functions in schema tests to authenticated;

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000001', 1,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "discount":{"kind":"percent","value":2000}}', 800, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'a cashier''s 20% discount is above their 10% limit');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000001', 1,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "discount":{"kind":"percent","value":2000}}', 800, 'a0000000-0000-0000-0000-0000000000a4')) $$),
  'ok', 'a manager (signing on this till) may give it');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000002', 2,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "price_override":700}', 700, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'not_permitted', 'cashiers may never override a price by default');
select tests.logout();
select tests.set_perm('manager', 'max_discount_bp', '500');
select tests.set_perm('cashier', 'price_override', 'approve');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000003', 3,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "discount":{"kind":"percent","value":1000}}', 900, 'a0000000-0000-0000-0000-0000000000a4')) $$),
  'approval_required', 'the owner can limit managers too');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000004', 4,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "discount":{"kind":"percent","value":1500}}', 850, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a4',
      'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a4'), 'amount', 150,
      'proof', tests.sign('approve|c7100000-0000-4000-8000-000000000004|150'))))) $$),
  'approval_required', 'a manager limited to 5% cannot approve a 15% discount');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000004', 4,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "discount":{"kind":"percent","value":1500}}', 850, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approval', jsonb_build_object('approver_member_id', 'a0000000-0000-0000-0000-0000000000a1',
      'key_id', tests.key_of('a0000000-0000-0000-0000-0000000000a1'), 'amount', 150,
      'proof', tests.sign('approve|c7100000-0000-4000-8000-000000000004|150'))))) $$),
  'ok', 'the owner can');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000005', 5,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "price_override":700}', 700, 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'with price_override = approve, an override needs a manager');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000005', 5,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "price_override":700}', 700, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('price_override',
      tests.approval('price_override', 'c7100000-0000-4000-8000-000000000005', 299, 'a0000000-0000-0000-0000-0000000000a1'))))) $$),
  'approval_required', 'an override approval must cover the whole price reduction (3 EGP here)');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000005', 5,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "price_override":700}', 700, 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('price_override',
      tests.approval('price_override', 'c7100000-0000-4000-8000-000000000005', 300, 'a0000000-0000-0000-0000-0000000000a1'))))) $$),
  'ok', 'the owner''s signature for the reduction approves it');
select is(tests.hint_of($$ select public.complete_order(tests.dsale('c7100000-0000-4000-8000-000000000006', 6,
    '{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0,
      "price_override":700}', 700, 'a0000000-0000-0000-0000-0000000000a7',
    jsonb_build_object('approvals', jsonb_build_object('price_override',
      tests.approval('price_override', 'c7100000-0000-4000-8000-000000000006', 0, 'a0000000-0000-0000-0000-0000000000a1'))))
    || '{"member_proof":"00"}') $$),
  'bad_proof', 'the override is covered by the sale signature (a tampered sale fails)');
select tests.logout();
select results_eq($$ select price_source, unit_price, catalog_unit_price, line_total from public.order_items
    where order_id = (select id from public.orders where client_uuid = 'c7100000-0000-4000-8000-000000000005') $$,
  $$ values ('override', 700::bigint, 1000::bigint, 700::bigint) $$, 'the override and the catalog price are both kept');
select is(private.sale_digest('{"lines":[{"variant_id":"v","quantity":1,"unit_price":1000}],"payments":[]}'),
  'v:1:1000::::|:||', 'a sale without overrides signs exactly as in Phase 4');

-- ===========================================================================
-- Drawer events
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.record_pos_events(tests.events(jsonb_build_array(
    tests.event('c7200000-0000-4000-8000-000000000001', 'void_line', 1000, 'a0000000-0000-0000-0000-0000000000a3'),
    tests.event('c7200000-0000-4000-8000-000000000002', 'void_cart', 3000, 'a0000000-0000-0000-0000-0000000000a3')),
    'a5f00000-0000-0000-0000-000000000001')) $$),
  'approval_required', 'a cashier cancelling a cart needs a manager');
select tests.logout();
select is((select count(*) from public.pos_events where client_uuid = 'c7200000-0000-4000-8000-000000000001'), 0::bigint,
  'a refused batch writes nothing (it stays in the outbox / sync failures)');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.record_pos_events(tests.events(jsonb_build_array(
    tests.event('c7200000-0000-4000-8000-000000000001', 'void_line', 1000, 'a0000000-0000-0000-0000-0000000000a3'),
    tests.event('c7200000-0000-4000-8000-000000000002', 'void_cart', 3000, 'a0000000-0000-0000-0000-0000000000a3',
      jsonb_build_object('approval', tests.approval('void_cart', 'c7200000-0000-4000-8000-000000000002', 3000,
                                                    'a0000000-0000-0000-0000-0000000000a4'))),
    tests.event('c7200000-0000-4000-8000-000000000003', 'reprint', 0, 'a0000000-0000-0000-0000-0000000000a3')),
    'a5f00000-0000-0000-0000-000000000001')) ->> 'recorded', '3', 'with the approval the batch is recorded');
select is(public.record_pos_events(tests.events(jsonb_build_array(
    tests.event('c7200000-0000-4000-8000-000000000001', 'void_line', 1000, 'a0000000-0000-0000-0000-0000000000a3')),
    'a5f00000-0000-0000-0000-000000000001')) ->> 'recorded', '0', 'events sent twice are recorded once');
select is(tests.hint_of($$ select public.record_pos_events(tests.events(jsonb_build_array(
    tests.event('c7200000-0000-4000-8000-000000000004', 'no_sale', 0, 'a0000000-0000-0000-0000-0000000000a3')))) $$),
  'not_permitted', 'no-sale is "never" for cashiers now');
select is(tests.hint_of($$ select public.record_pos_events(tests.events(jsonb_build_array(
    tests.event('c7200000-0000-4000-8000-000000000005', 'void_line', 1000, 'a0000000-0000-0000-0000-0000000000a7')
    || '{"member_proof":"00"}'))) $$),
  'bad_proof', 'an event signed for someone else with a forged proof is refused');
select is((select count(*) from public.pos_events), 0::bigint, 'cashiers cannot read the events');
select throws_ok($$ insert into public.pos_events (org_id, store_id, register_id, client_uuid, kind, member_id, user_id)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001',
          gen_random_uuid(), 'void_line', 'a0000000-0000-0000-0000-0000000000a3', '33333333-3333-3333-3333-333333333333') $$,
  '42501', null, 'nor write them directly');
select tests.logout();
select is((select approved_by from public.pos_events where client_uuid = 'c7200000-0000-4000-8000-000000000002'),
  '44444444-4444-4444-4444-444444444444'::uuid, 'the cancelled cart records its approver');
select throws_ok($$ update public.pos_events set amount = 0 $$, 'P0001', null, 'events are append-only');

-- ===========================================================================
-- Loss prevention and the audit viewer
-- ===========================================================================
select tests.login_as('44444444-4444-4444-4444-444444444444');
select results_eq($$ select (x ->> 'void_lines')::int, (x ->> 'void_carts_amount')::bigint, (x ->> 'reprints')::int
    from jsonb_array_elements(public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      now() - interval '1 day', now() + interval '1 day')) x
    where x ->> 'member_id' = 'a0000000-0000-0000-0000-0000000000a3' $$,
  $$ values (1, 3000::bigint, 1) $$, 'the summary counts the cashier''s voids and reprints');
select is((public.loss_prevention_events('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day',
    now() + interval '1 day', null, null, 'a0000000-0000-0000-0000-0000000000a3', 'void_cart') ->> 'total')::int, 1,
  'and lists them, filtered by member and kind');
select is(tests.hint_of($$ select public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day',
    now(), 'a2000000-0000-0000-0000-000000000002') $$), 'not_allowed', 'a manager sees only their branches');
select is((select count(*) from jsonb_array_elements(public.search_audit_log('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    p_entity => 'role_permissions') -> 'rows')), 0::bigint, 'a manager does not see org-wide config changes');
select tests.logout();
select tests.login_as('11111111-1111-1111-1111-111111111111');
select ok((public.search_audit_log('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', p_entity => 'role_permissions') ->> 'total')::int >= 2,
  'the owner sees every change to the matrix');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day', now()) $$),
  'not_allowed', 'cashiers have no loss-prevention view');
select is(tests.hint_of($$ select public.search_audit_log('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$), 'not_allowed',
  'nor the audit log');
select tests.logout();
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day', now()) $$),
  'not_allowed', 'another org neither');
select tests.logout();

-- ===========================================================================
-- Sync failures for the new kinds: kept, then retried as the cashier who reported them
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
create temp table refused as select tests.cash('c7300000-0000-4000-8000-000000000001', 'a5f00000-0000-0000-0000-000000000001',
  'pay_out', 6000, 'a0000000-0000-0000-0000-0000000000a3') as p;
select is(tests.hint_of($$ select public.record_cash_movement((select p from refused)) $$), 'approval_required',
  'a pay-out over the limit, made offline without approval, is refused at sync');
select lives_ok($$ select public.report_sync_failure((select p from refused), 'approval_required', null, 'cash_movement') $$,
  'the till reports it');
select tests.logout();
select is((select kind from public.sync_failures where client_uuid = 'c7300000-0000-4000-8000-000000000001'), 'cash_movement',
  'the server keeps it with its kind');
select tests.set_perm('cashier', 'cash_movement_limit', null);
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.retry_sync_failure('c7300000-0000-4000-8000-000000000001') ->> 'ok', 'true',
  'after the owner raised the limit, the manager retries it');
select tests.logout();
select results_eq($$ select created_by, synced_by from public.cash_movements where client_uuid = 'c7300000-0000-4000-8000-000000000001' $$,
  $$ values ('33333333-3333-3333-3333-333333333333'::uuid, '44444444-4444-4444-4444-444444444444'::uuid) $$,
  'recorded as the cashier''s, synced by the manager');

select ok(not has_function_privilege('anon', 'public.save_permissions(uuid, jsonb, jsonb)', 'execute'), 'anon cannot save permissions');
select ok(not has_function_privilege('anon', 'public.record_pos_events(jsonb)', 'execute'), 'anon cannot record events');
select ok(not has_function_privilege('anon', 'public.complete_return(jsonb)', 'execute'), 'anon cannot return');
select ok(not has_function_privilege('anon', 'public.complete_exchange(jsonb)', 'execute'), 'anon cannot exchange');

select * from finish();
rollback;
