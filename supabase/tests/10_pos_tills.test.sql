-- Before-merge Phase 3 items: scale PLUs through the import, and manager-approved takeover
-- of another cashier's held order (audited, throttled like every PIN check).
begin;
\ir fixtures/tenants.psql
select no_plan();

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
grant execute on all functions in schema tests to authenticated, anon;

-- ===========================================================================
-- Import: scale_plu
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select lives_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
    {"row":2,"name_ar":"كاجو","sell_by":"weight","price_per_kg":62000,"sku":"IMP-CSH","scale_plu":"102"},
    {"row":3,"name_ar":"مياه","sell_by":"unit","price":700,"sku":"IMP-WTR"}
  ]') $$, 'import creates products with a PLU');
select is((select scale_plu from public.product_variants where sku = 'IMP-CSH'), '102', 'new variant gets its PLU');
select is((select scale_plu from public.product_variants where sku = 'IMP-WTR'), null, 'no PLU column value → none');

select lives_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
    {"row":2,"name_ar":"كاجو","sell_by":"weight","price_per_kg":63000,"sku":"IMP-CSH"}
  ]') $$, 'update row without a PLU');
select is((select scale_plu from public.product_variants where sku = 'IMP-CSH'), '102', '... keeps the current PLU');

select lives_ok($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
    {"row":2,"name_ar":"كاجو","sell_by":"weight","price_per_kg":63000,"sku":"IMP-CSH","scale_plu":"202"}
  ]') $$, 'update row with a new PLU');
select is((select scale_plu from public.product_variants where sku = 'IMP-CSH'), '202', '... changes it');

select is(tests.hint_of($$ select public.import_products('a1000000-0000-0000-0000-000000000001', '[
    {"row":2,"name_ar":"فستق","sell_by":"weight","price_per_kg":95000,"sku":"IMP-PIS","scale_plu":"0202"}
  ]') $$), '23505', 'a PLU equal as a number to another variant''s is refused (whole import rolls back)');
select is((select count(*) from public.product_variants where sku = 'IMP-PIS'), 0::bigint, 'nothing from the refused import');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select lives_ok($$ select public.import_products('b1000000-0000-0000-0000-000000000001', '[
    {"row":2,"name_ar":"كاجو","sell_by":"weight","price_per_kg":60000,"sku":"B-CSH","scale_plu":"202"}
  ]') $$, 'PLUs are unique per org: org B can use 202 too');
select tests.logout();

-- ===========================================================================
-- Held orders: resuming another member's needs a manager PIN and is audited
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');  -- cashier A resumes the manager's held order
select is(public.approve_held_order('a1000000-0000-0000-0000-000000000001', 'c1000000-0000-4000-8000-000000000001',
    '44444444-4444-4444-4444-444444444444', 'a0000000-0000-0000-0000-0000000000a1', '0000') ->> 'reason',
  'wrong_pin', 'a wrong PIN is refused');
select is(public.approve_held_order('a1000000-0000-0000-0000-000000000001', 'c1000000-0000-4000-8000-000000000001',
    '44444444-4444-4444-4444-444444444444', 'a0000000-0000-0000-0000-0000000000a1', '2580') ->> 'ok',
  'true', 'the owner''s PIN approves the takeover');
select is(tests.hint_of($$ select public.approve_held_order('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    '33333333-3333-3333-3333-333333333333', 'a0000000-0000-0000-0000-0000000000a1', '2580') $$),
  'invalid_payload', 'your own held order needs no approval');
select is(tests.hint_of($$ select public.approve_held_order('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    '22222222-2222-2222-2222-222222222222', 'a0000000-0000-0000-0000-0000000000a1', '2580') $$),
  'invalid_payload', 'the owner of a held order must be a member of the branch''s org');
select is(tests.hint_of($$ select public.approve_held_order('a2000000-0000-0000-0000-000000000002', gen_random_uuid(),
    '44444444-4444-4444-4444-444444444444', 'a0000000-0000-0000-0000-0000000000a1', '2580') $$),
  'not_allowed', 'a cashier cannot request takeovers in a branch they are not assigned to');
select tests.logout();

select results_eq($$ select actor_id, entity, entity_id, new_data ->> 'owner_id', new_data ->> 'approved_by'
    from public.audit_log where action = 'held_order.resume' and org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$,
  $$ values ('33333333-3333-3333-3333-333333333333'::uuid, 'held_order', 'c1000000-0000-4000-8000-000000000001'::uuid,
             '44444444-4444-4444-4444-444444444444', '11111111-1111-1111-1111-111111111111') $$,
  'the takeover is logged once: who resumed, whose order, who approved');
select is((select count(*) from public.audit_log where action = 'pin.failed'
           and actor_id = '33333333-3333-3333-3333-333333333333'), 1::bigint,
  'a wrong takeover PIN counts toward the same throttle as discount approvals');

-- The shared throttle: 9 more failures (10 in the hour) block discount approvals too.
-- (A locked PIN answers "locked" without counting, so the failures go to both approvers:
-- 5 on the manager, who gets locked on the 5th, and 4 more on the owner.)
select tests.login_as('33333333-3333-3333-3333-333333333333');
select public.approve_held_order('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    '44444444-4444-4444-4444-444444444444', 'a0000000-0000-0000-0000-0000000000a4', '0000')
from generate_series(1, 5);
select public.approve_held_order('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    '44444444-4444-4444-4444-444444444444', 'a0000000-0000-0000-0000-0000000000a1', '0000')
from generate_series(1, 4);
select is(public.request_discount_approval('a1000000-0000-0000-0000-000000000001', gen_random_uuid(),
    'a0000000-0000-0000-0000-0000000000a1', '2580', 100) ->> 'reason', 'too_many_attempts',
  'after 10 wrong PINs across takeovers and discounts the cashier is refused');
select tests.logout();

select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from public.audit_log where action = 'held_order.resume'
           and org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'owner B cannot read org A''s takeover log');
select tests.logout();

select ok(not has_function_privilege('anon', 'public.approve_held_order(uuid, uuid, uuid, uuid, text)', 'execute'),
  'anon cannot approve takeovers');

select * from finish();
rollback;
