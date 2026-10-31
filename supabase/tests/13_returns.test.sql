-- Phase 5 returns and exchanges: partial returns by line or weight, never more than sold minus
-- already returned, refund tenders, restock vs damaged, no-receipt and late returns, returns of a
-- sale that hasn't synced yet, idempotency, and exchange atomicity.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

create function tests.item_of(p_order uuid, p_variant uuid) returns uuid language sql security definer as $$
  select i.id from public.order_items i join public.orders o on o.id = i.order_id
  where o.client_uuid = p_order and i.variant_id = p_variant;
$$;
create function tests.line(p_order uuid, p_variant uuid, p_qty bigint, p_disposition text default 'restock') returns jsonb
language sql as $$
  select jsonb_build_object('order_item_id', tests.item_of(p_order, p_variant), 'quantity', p_qty, 'disposition', p_disposition);
$$;
grant execute on all functions in schema tests to authenticated;

-- ===========================================================================
-- Refund per line. Same vectors as tests/unit/refund.test.ts.
-- ===========================================================================
select is(private.refund_line(36000, 750, 0, 0, 250), 12000::bigint, '250 g of a 750 g line: a third');
select is(private.refund_line(1000, 3, 0, 0, 1), 333::bigint, 'one of three pieces rounds');
select is(private.refund_line(1000, 3, 1, 333, 1), 333::bigint, 'the second piece too');
select is(private.refund_line(1000, 3, 2, 666, 1), 334::bigint, 'the last piece takes the remainder');
select is(private.refund_line(1001, 2, 0, 0, 1), 501::bigint, 'half rounds up');
select is(private.refund_line(5, 8, 0, 0, 1), 1::bigint, 'rounding up on a tiny line');
select is(private.refund_line(5, 8, 5, 5, 1), 0::bigint, 'never more than what is left of the line');
select is(private.refund_line(5, 8, 5, 5, 3), 0::bigint, 'the rest of a fully refunded line is 0');
select is(private.refund_line(0, 4, 0, 0, 2), 0::bigint, 'a free line refunds nothing');

-- ===========================================================================
-- Sales to return (on the fixture shift of A1/R1)
--   W: 750 g almonds (480 EGP/kg) = 360 EGP, paid 200 card + 160 cash
--   P: 3 pepsi = 30 EGP cash
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select lives_ok($$ select public.complete_order(tests.sale('c6100000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":750,"unit_price":48000,"tax_rate_bp":0}]', 36000,
    '[{"method":"card","amount":20000},{"method":"cash","amount":16000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'sale W');
select lives_ok($$ select public.complete_order(tests.sale('c6100000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":3,"unit_price":1000,"tax_rate_bp":0}]', 3000,
    '[{"method":"cash","amount":3000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'sale P');
select tests.logout();
create temp table s0 as select tests.stock_of('a5000000-0000-0000-0000-000000000001') as almonds,
                               tests.stock_of('a5000000-0000-0000-0000-000000000002') as pepsi;

-- ===========================================================================
-- Permission: cashiers' refunds need an approval by default
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 250)),
    12000, '[{"method":"card","amount":12000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'a cashier refund without an approval is refused by the database');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 250)),
    12000, '[{"method":"card","amount":12000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('refund', tests.approval('refund',
      'c6200000-0000-4000-8000-000000000001', 12000, 'a0000000-0000-0000-0000-0000000000a7', 'original'))))) $$),
  'approval_required', 'another cashier''s signature is no approval');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 250)),
    12000, '[{"method":"cash","amount":12000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('refund_mode', 'cash', 'approvals', jsonb_build_object('refund', tests.approval('refund',
      'c6200000-0000-4000-8000-000000000001', 12000, 'a0000000-0000-0000-0000-0000000000a4', 'original'))))) $$),
  'approval_required', 'an approval for a refund to the original tenders can''t pay the same amount out in cash');
select is(public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 250)),
    12000, '[{"method":"card","amount":12000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('refund', tests.approval('refund',
      'c6200000-0000-4000-8000-000000000001', 12000, 'a0000000-0000-0000-0000-0000000000a4', 'original'))))) ->> 'receipt_number',
  'A1-R1-R000001', 'with a manager''s signed approval: 250 g back, return receipt R000001');
select tests.logout();
select is((select approved_by from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000001'),
  '44444444-4444-4444-4444-444444444444'::uuid, 'the return records its approver');
select is(tests.stock_of('a5000000-0000-0000-0000-000000000001') - (select almonds from s0), 250::bigint, '250 g restocked');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 250)),
    12000, '[{"method":"card","amount":12000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('refund', tests.approval('refund',
      'c6200000-0000-4000-8000-000000000001', 12000, 'a0000000-0000-0000-0000-0000000000a4', 'original'))))) ->> 'replayed',
  'true', 'the same return sent again is a replay (no second refund)');
select tests.logout();
select is((select count(*) from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000001'), 1::bigint,
  'recorded once');

-- From here on cashiers may refund without approval.
select tests.set_perm('cashier', 'refund', 'allow');
select tests.set_perm('cashier', 'refund_limit', null);

-- ===========================================================================
-- Never more than sold minus already returned
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000001', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 200)),
    9600, '[{"method":"card","amount":9600}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'replay_mismatch', 'the same key with other goods is refused');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 501)),
    24000, '[{"method":"cash","amount":24000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'over_return', '501 g when 500 g are left is refused');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 500)),
    24000, '[{"method":"card","amount":9000},{"method":"cash","amount":15000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'invalid_refund', 'more back on the card than is left on it (80 EGP) is refused');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 500)),
    23999, '[{"method":"card","amount":8000},{"method":"cash","amount":15999}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'totals_mismatch', 'the server computes the refund: the till''s total must match');
select is((public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000002', 2,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 500)),
    24000, '[{"method":"card","amount":8000},{"method":"cash","amount":16000}]', 'a0000000-0000-0000-0000-0000000000a3'))
    ->> 'total')::bigint, 24000::bigint, 'the rest of the line: 360 − 120 = 240 EGP');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000003', 3,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000001',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001', 1)),
    0, '[]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'over_return', 'not even 1 g more once the line is fully returned');
select tests.logout();
select results_eq($$ select sum(ri.quantity)::bigint, sum(ri.amount)::bigint from public.return_items ri
    where ri.order_item_id = tests.item_of('c6100000-0000-4000-8000-000000000001', 'a5000000-0000-0000-0000-000000000001') $$,
  $$ values (750::bigint, 36000::bigint) $$, 'Σ returned = sold and Σ refunded = the line total, to the piaster');
select is((select returned_total from public.orders where client_uuid = 'c6100000-0000-4000-8000-000000000001'), 36000::bigint,
  'the order''s returned total follows');
select is(private.order_refundable((select id from public.orders where client_uuid = 'c6100000-0000-4000-8000-000000000001')),
  '{"card": 0, "cash": 0}'::jsonb, 'nothing is left to refund on any tender');

-- ===========================================================================
-- Damaged vs restock, cash mode, duplicates
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000004', 4,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1),
                      tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1)),
    2000, '[{"method":"cash","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'invalid_payload', 'the same line twice in one return is refused');
select lives_ok($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000004', 4,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1, 'damaged')),
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'a damaged pepsi comes back');
select tests.logout();
select is(tests.stock_of('a5000000-0000-0000-0000-000000000002'), (select pepsi from s0),
  'damaged: back and written off, stock unchanged');
select results_eq($$ select type::text, qty_delta, reason_code from public.inventory_movements
    where return_id = (select id from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000004')
    order by qty_delta desc $$,
  $$ values ('return', 1::bigint, null::text), ('waste', -1::bigint, 'damaged') $$,
  'the ledger shows the return and the write-off');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000005', 5,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"card","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3',
    '{"refund_mode":"cash"}')) $$),
  'invalid_refund', 'cash mode with a card tender is refused');
select tests.logout();

-- ===========================================================================
-- Late returns and returns without a receipt: return_no_receipt
-- ===========================================================================
update public.orders set client_created_at = now() - interval '20 days'
where client_uuid = 'c6100000-0000-4000-8000-000000000002';
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000016', 16,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('client_created_at', now() - interval '10 days'))) $$),
  'approval_required', 'a backdated device clock does not dodge the return window');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000006', 6,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'approval_required', 'after the 14-day window a cashier needs a manager');
select is((public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000006', 6,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000002', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('return_no_receipt', tests.approval('return_no_receipt',
      'c6200000-0000-4000-8000-000000000006', 1000, 'a0000000-0000-0000-0000-0000000000a1', 'original'))))) ->> 'total')::bigint,
  1000::bigint, 'with the owner''s approval it goes through');
select tests.logout();
select is((select late from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000006'), true, 'marked late');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000007', 7,
    'a5f00000-0000-0000-0000-000000000001', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]',
    2000, '[{"method":"cash","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3', '{"refund_mode":"cash"}')) $$),
  'approval_required', 'a no-receipt return needs a manager');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000007', 7,
    'a5f00000-0000-0000-0000-000000000001', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]',
    2000, '[{"method":"cash","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('approvals', jsonb_build_object('return_no_receipt', tests.approval('return_no_receipt',
      'c6200000-0000-4000-8000-000000000007', 2000, 'a0000000-0000-0000-0000-0000000000a4', 'original'))))) $$),
  'invalid_refund', 'a no-receipt return is refunded in cash only');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000007', 7,
    'a5f00000-0000-0000-0000-000000000001', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":900,"tax_rate_bp":0}]',
    1800, '[{"method":"cash","amount":1800}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('refund_mode', 'cash', 'approvals', jsonb_build_object('return_no_receipt', tests.approval('return_no_receipt',
      'c6200000-0000-4000-8000-000000000007', 2000, 'a0000000-0000-0000-0000-0000000000a4', 'cash'))))) $$),
  'price_unknown', 'a no-receipt price the item never had is refused');
select is((public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000007', 7,
    'a5f00000-0000-0000-0000-000000000001', null,
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]',
    2000, '[{"method":"cash","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('refund_mode', 'cash', 'approvals', jsonb_build_object('return_no_receipt', tests.approval('return_no_receipt',
      'c6200000-0000-4000-8000-000000000007', 2000, 'a0000000-0000-0000-0000-0000000000a4', 'cash'))))) ->> 'total')::bigint,
  2000::bigint, 'with the manager''s approval, priced at the catalog price');
select tests.logout();
select results_eq($$ select no_receipt, order_id from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000007' $$,
  $$ values (true, null::uuid) $$, 'recorded as a no-receipt return');

-- ===========================================================================
-- A return of a sale that hasn't reached the server yet (sold offline, still in the outbox)
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000008', 8,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000009',
    '[{"line":1,"quantity":1}]',
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'order_not_found', 'before its sale lands, the return is refused (the till sends the sale first)');
select is((select count(*) from public.returns where client_uuid = 'c6200000-0000-4000-8000-000000000008'), 0::bigint,
  'and nothing was written');
select lives_ok($$ select public.complete_order(tests.sale('c6100000-0000-4000-8000-000000000009', 9,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3', '{"offline":true}')) $$,
  'the offline sale syncs');
select is((public.complete_return(tests.ret('c6200000-0000-4000-8000-000000000008', 8,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000009',
    '[{"line":1,"quantity":1}]',
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) ->> 'total')::bigint, 1000::bigint,
  'then its return syncs right after (the till names the line by its number: it never knew the server''s ids)');

-- Online lookup of a receipt (another register would use it).
select results_eq($$ select x ->> 'quantity', x ->> 'returned_quantity'
    from jsonb_array_elements((public.find_order_for_return('a1000000-0000-0000-0000-000000000001', 'a1-r1-000002') -> 'items')) x $$,
  $$ values ('3', '2') $$, 'find_order_for_return: sold and already returned, per line');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(public.find_order_for_return('b1000000-0000-0000-0000-000000000001', 'A1-R1-000002'), null,
  'another org cannot look up the receipt');
select is(tests.hint_of($$ select public.complete_return(tests.ret('c6200000-0000-4000-8000-0000000000b1', 1,
    'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000002',
    '[{"order_item_id":"00000000-0000-4000-8000-000000000000","quantity":1}]',
    1000, '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$),
  'not_allowed', 'nor return in org A''s branch');
select tests.logout();

-- ===========================================================================
-- Exchange: return + new sale in one transaction
-- ===========================================================================
create function tests.exchange(p_ret uuid, p_sale uuid, p_seq bigint, p_ret_lines jsonb, p_ret_total bigint, p_refunds jsonb,
                               p_sale_lines jsonb, p_sale_total bigint, p_payments jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'return', tests.ret(p_ret, p_seq, 'a5f00000-0000-0000-0000-000000000001', 'c6100000-0000-4000-8000-000000000020',
                        p_ret_lines, p_ret_total, p_refunds, 'a0000000-0000-0000-0000-0000000000a3'),
    'sale', tests.sale(p_sale, p_seq + 100, 'a5f00000-0000-0000-0000-000000000001', p_sale_lines, p_sale_total, p_payments,
                       'a0000000-0000-0000-0000-0000000000a3'));
$$;
grant execute on all functions in schema tests to authenticated;

select tests.login_as('33333333-3333-3333-3333-333333333333');
select lives_ok($$ select public.complete_order(tests.sale('c6100000-0000-4000-8000-000000000020', 20,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":2,"unit_price":1000,"tax_rate_bp":0}]', 2000,
    '[{"method":"cash","amount":2000}]', 'a0000000-0000-0000-0000-0000000000a3')) $$,
  'sale E: 2 pepsi');
select tests.logout();
create temp table counts as select
  (select count(*) from public.returns) as returns, (select count(*) from public.orders) as orders,
  (select count(*) from public.payments) as payments, (select count(*) from public.inventory_movements) as movements;
select tests.login_as('33333333-3333-3333-3333-333333333333');

-- The new sale is wrong (totals): nothing of the exchange is written.
select is(tests.hint_of($$ select public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000001', 'c6400000-0000-4000-8000-000000000001', 30,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"exchange","amount":1000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000,"tax_rate_bp":0}]', 11999,
    '[{"method":"exchange","amount":1000},{"method":"cash","amount":10999}]')) $$),
  'totals_mismatch', 'an exchange whose sale is wrong is refused');
-- The return is wrong (more than sold): nothing is written either.
select is(tests.hint_of($$ select public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000001', 'c6400000-0000-4000-8000-000000000001', 30,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 3)),
    3000, '[{"method":"exchange","amount":3000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000,"tax_rate_bp":0}]', 12000,
    '[{"method":"exchange","amount":3000},{"method":"cash","amount":9000}]')) $$),
  'over_return', 'an exchange whose return is wrong is refused');
select tests.logout();
select results_eq($$ select (select count(*) from public.returns), (select count(*) from public.orders),
    (select count(*) from public.payments), (select count(*) from public.inventory_movements) $$,
  $$ select returns, orders, payments, movements from counts $$,
  'exchange atomicity: no return, order, payment or stock movement from the refused exchanges');
select is((select count(*) from public.register_counters where last_return_seq >= 30 or last_seq >= 130), 0::bigint,
  'and the receipt counters did not move');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000001', 'c6400000-0000-4000-8000-000000000001', 30,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"cash","amount":1000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000,"tax_rate_bp":0}]', 12000,
    '[{"method":"exchange","amount":1000},{"method":"cash","amount":11000}]')) $$),
  'payment_mismatch', 'the credit must be an exchange tender on the return too');
-- 1 pepsi (10 EGP credit) for 250 g almonds (120 EGP): the customer pays 110 EGP.
select is((public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000001', 'c6400000-0000-4000-8000-000000000001', 30,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"exchange","amount":1000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000,"tax_rate_bp":0}]', 12000,
    '[{"method":"exchange","amount":1000},{"method":"cash","amount":11000}]')) ->> 'credit')::bigint, 1000::bigint,
  'an exchange: 10 EGP credit, 110 EGP paid');
select is((public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000001', 'c6400000-0000-4000-8000-000000000001', 30,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"exchange","amount":1000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":250,"unit_price":48000,"tax_rate_bp":0}]', 12000,
    '[{"method":"exchange","amount":1000},{"method":"cash","amount":11000}]')) ->> 'replayed')::boolean, true,
  'sent again, the exchange is a replay');
select tests.logout();
select results_eq($$ select r.kind, r.exchange_order_id = o.id from public.returns r, public.orders o
    where r.client_uuid = 'c6300000-0000-4000-8000-000000000001' and o.client_uuid = 'c6400000-0000-4000-8000-000000000001' $$,
  $$ values ('exchange', true) $$, 'the return points at its new sale');
select results_eq($$ select p.kind::text, p.method::text, p.amount from public.payments p
    where p.order_id = (select id from public.orders where client_uuid = 'c6400000-0000-4000-8000-000000000001')
       or p.return_id = (select id from public.returns where client_uuid = 'c6300000-0000-4000-8000-000000000001')
    order by p.kind::text, p.method::text $$,
  $$ values ('refund', 'exchange', 1000::bigint), ('sale', 'cash', 11000::bigint), ('sale', 'exchange', 1000::bigint) $$,
  'credit on both sides, only the difference in cash');

-- The other way: a 10 EGP return for a 5.76 EGP item. The credit is the smaller total; the rest
-- comes back in cash.
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000002', 'c6400000-0000-4000-8000-000000000002', 31,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"exchange","amount":600},{"method":"cash","amount":400}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":12,"unit_price":48000,"tax_rate_bp":0}]', 576,
    '[{"method":"exchange","amount":576}]')) $$), 'payment_mismatch', 'a credit that isn''t the smaller total is refused');
select tests.logout();
select is((select count(*) from public.returns where client_uuid = 'c6300000-0000-4000-8000-000000000002'), 0::bigint,
  'a credit split that doesn''t match the smaller total was refused (no return written)');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000003', 'c6400000-0000-4000-8000-000000000003', 32,
    jsonb_build_array(tests.line('c6100000-0000-4000-8000-000000000020', 'a5000000-0000-0000-0000-000000000002', 1)),
    1000, '[{"method":"exchange","amount":576},{"method":"cash","amount":424}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000001","quantity":12,"unit_price":48000,"tax_rate_bp":0}]', 576,
    '[{"method":"exchange","amount":576}]')) -> 'return' ->> 'total')::bigint, 1000::bigint,
  'a cheaper new item: 5.76 EGP credit, 4.24 EGP back in cash');
select tests.logout();

-- A refused exchange a manager dismissed: sent again, nothing of it is written (not even its sale).
insert into public.sync_failures (client_uuid, org_id, store_id, register_id, kind, payload, hint, reported_by, resolved_at, resolution)
values ('c6300000-0000-4000-8000-000000000009', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
        'a1e00000-0000-0000-0000-000000000001', 'exchange', '{}', 'x', '33333333-3333-3333-3333-333333333333', now(), 'dismissed');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((public.complete_exchange(tests.exchange(
    'c6300000-0000-4000-8000-000000000009', 'c6400000-0000-4000-8000-000000000009', 40,
    '[{"line":1,"quantity":1}]', 1000, '[{"method":"exchange","amount":1000}]',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"exchange","amount":1000}]')) ->> 'dismissed')::boolean, true, 'a dismissed exchange answers dismissed');
select tests.logout();
select is((select count(*) from public.orders where client_uuid = 'c6400000-0000-4000-8000-000000000009'), 0::bigint,
  'and its sale was not written');

-- Exchange credit never reaches the drawer.
select is(((private.shift_totals('a5f00000-0000-0000-0000-000000000001') -> 'sales_by_method' ->> 'exchange')::bigint), 1576::bigint,
  'exchange tenders are reported on their own');

select * from finish();
rollback;
