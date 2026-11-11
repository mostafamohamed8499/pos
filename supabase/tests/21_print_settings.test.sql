-- Hardware: per-register printer settings: validation, who may write them, and the till's pull.
begin;
\ir fixtures/tenants.psql
select no_plan();

\set owner_a '''11111111-1111-1111-1111-111111111111'''
\set owner_b '''22222222-2222-2222-2222-222222222222'''
\set cashier_a '''33333333-3333-3333-3333-333333333333'''
\set manager_a '''44444444-4444-4444-4444-444444444444'''
\set admin '''55555555-5555-5555-5555-555555555555'''
\set reg_a1 '''a1e00000-0000-0000-0000-000000000001'''
\set reg_a2 '''a2e00000-0000-0000-0000-000000000002'''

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

-- ---------------------------------------------------------------------------
-- Validation
-- ---------------------------------------------------------------------------
select ok(private.valid_print_settings('{}'), 'empty settings are the defaults');
select ok(private.valid_print_settings(
  '{"paper_width":58,"auto_cut":false,"copies":2,"drawer_enabled":true,"drawer_pin":5,"drawer_pulse_ms":200,
    "show_logo":true,"logo":"data:image/png;base64,iVBORw0KGgo=","footer":"شكرا لزيارتكم"}'), 'a full set is accepted');
select ok(not private.valid_print_settings(v::jsonb), 'refused: ' || v)
from (values ('[]'), ('{"paper_width":72}'), ('{"paper_width":"80"}'), ('{"copies":0}'), ('{"copies":4}'),
             ('{"auto_cut":"yes"}'), ('{"drawer_pin":3}'), ('{"drawer_pulse_ms":10}'), ('{"drawer_pulse_ms":501}'),
             ('{"drawer_pulse_ms":100.5}'), ('{"logo":"https://example.com/logo.png"}'),
             ('{"logo":"data:image/svg+xml;base64,AAAA"}'), ('{"unknown":1}')) x(v);
select ok(not private.valid_print_settings(jsonb_build_object('footer', repeat('x', 301))), 'a footer over 300 characters is refused');
select ok(not private.valid_print_settings(jsonb_build_object('logo', 'data:image/png;base64,' || repeat('A', 44000))),
  'a logo over the size cap is refused');
select ok(not private.valid_print_settings(null), 'null is refused');

-- ---------------------------------------------------------------------------
-- Who may write
-- ---------------------------------------------------------------------------
select tests.login_as(:owner_a);
select lives_ok($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001',
  '{"paper_width":58,"copies":2,"footer":null}') $$, 'the owner saves a register''s settings');
select is((select print_settings from public.registers where id = :reg_a1), '{"paper_width":58,"copies":2}'::jsonb,
  'saved without the null key');
select is(tests.hint_of($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001', '{"copies":9}') $$),
  'invalid_print_settings', 'invalid settings are refused with a hint');
select is(tests.hint_of($$ select public.set_register_print_settings('b1e00000-0000-0000-0000-000000000001', '{}') $$),
  'not_allowed', 'not for a register of another org');
select throws_ok($$ update public.registers set print_settings = '{"copies":9}' where id = 'a1e00000-0000-0000-0000-000000000001' $$,
  '23514', null, 'a direct update cannot store invalid settings either');
select tests.logout();

select tests.login_as(:manager_a);
select lives_ok($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001', '{"paper_width":80}') $$,
  'a manager saves settings in their branch');
select is(tests.hint_of($$ select public.set_register_print_settings('a2e00000-0000-0000-0000-000000000002', '{}') $$),
  'not_allowed', 'a manager cannot touch a branch they do not hold');
select tests.logout();

-- Cashiers (and so device sessions, which are cashiers of one branch) cannot write.
select tests.login_as(:cashier_a);
select is(tests.hint_of($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001', '{}') $$),
  'not_allowed', 'a cashier cannot change printer settings');
select is(tests.update_count('registers', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint, 'nor update registers directly');
select tests.logout();

select tests.login_as(:owner_b);
select is(tests.hint_of($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001', '{}') $$),
  'not_allowed', 'another org''s owner is refused');
select tests.logout();

select tests.login_as(:admin, 'aal2');
select is(tests.hint_of($$ select public.set_register_print_settings('a1e00000-0000-0000-0000-000000000001', '{}') $$),
  'not_allowed', 'super admins do not write shop settings');
select tests.logout();

select is((select print_settings from public.registers where id = :reg_a1), '{"paper_width":80}'::jsonb,
  'only the allowed writes landed');
select is((select print_settings from public.registers where id = :reg_a2), '{}'::jsonb, 'other registers are untouched');

-- ---------------------------------------------------------------------------
-- The till's pull carries them
-- ---------------------------------------------------------------------------
select tests.login_as(:cashier_a);
select is(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', null, null) -> 'register' -> 'print_settings',
  '{"paper_width":80,"logo_md5":null}'::jsonb, 'the pull returns the register''s printer settings');
select is(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', null, null) -> 'register' ->> 'name', 'A1 R1',
  'beside the rest of the register');
select ok(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', null, null) ? 'billing', 'v4''s billing state is still there');
select is(tests.hint_of($$ select public.pos_sync_pull('b1e00000-0000-0000-0000-000000000001', '0', null, null) $$),
  'register_unavailable', 'a register of another org still cannot be pulled');
select tests.logout();

-- The logo itself stays out of the pull (it would travel every 30 seconds): the till gets its md5
-- and reads the logo from its register row when that changes.
update public.registers set print_settings = '{"logo":"data:image/png;base64,iVBORw0KGgo="}' where id = :reg_a1;
select tests.login_as(:cashier_a);
select is(public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '0', null, null) -> 'register' -> 'print_settings',
  jsonb_build_object('logo_md5', md5('data:image/png;base64,iVBORw0KGgo=')), 'the pull carries the logo''s md5, not the logo');
select is((select print_settings ->> 'logo' from public.registers where id = :reg_a1), 'data:image/png;base64,iVBORw0KGgo=',
  'a cashier of the branch can read the logo from the register row');
select is((select count(*) from public.registers where id = :reg_a2), 0::bigint, 'but not a register of a branch they do not hold');
select tests.logout();

select has_function_privilege('authenticated', 'private.pos_sync_pull_v4(uuid, text, text, jsonb, integer)', 'execute') is false
  as closed \gset
select ok(:'closed'::boolean, 'the previous pull version is not callable directly');

select * from finish();
rollback;
