-- Staff: PIN-only staff, role rules (no escalation), deactivation reaching tills, register pairing,
-- device sessions, invitations, ownership transfer, plan limits, audit.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

-- Accounts the server would have made (inert staff/device accounts) and invitees.
insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data) values
  ('77777777-0000-0000-0000-000000000001', 's1@staff.invalid', 'authenticated', 'authenticated',
   '{"kind":"staff","created_by":"44444444-4444-4444-4444-444444444444"}', '{}'),
  ('77777777-0000-0000-0000-000000000002', 's2@staff.invalid', 'authenticated', 'authenticated',
   '{"kind":"staff","created_by":"11111111-1111-1111-1111-111111111111"}', '{}'),
  ('77777777-0000-0000-0000-000000000003', 's3@staff.invalid', 'authenticated', 'authenticated',
   '{"kind":"staff","created_by":"22222222-2222-2222-2222-222222222222"}', '{}'),
  ('77777777-0000-0000-0000-000000000004', 's4@staff.invalid', 'authenticated', 'authenticated',
   '{"kind":"staff","created_by":"22222222-2222-2222-2222-222222222222"}', '{}'),
  ('77777777-0000-0000-0000-000000000005', 's5@staff.invalid', 'authenticated', 'authenticated',
   '{"kind":"staff","created_by":"22222222-2222-2222-2222-222222222222"}', '{}'),
  ('88888888-0000-0000-0000-000000000001', 'd1@device.invalid', 'authenticated', 'authenticated', '{"kind":"device"}', '{}'),
  ('88888888-0000-0000-0000-000000000002', 'd2@device.invalid', 'authenticated', 'authenticated', '{"kind":"device"}', '{}'),
  ('88888888-0000-0000-0000-000000000003', 'd3@device.invalid', 'authenticated', 'authenticated', '{"kind":"device"}', '{}'),
  ('88888888-0000-0000-0000-000000000004', 'd4@device.invalid', 'authenticated', 'authenticated', '{"kind":"device"}', '{}'),
  ('99999999-0000-0000-0000-000000000001', 'invitee-a@test.local', 'authenticated', 'authenticated', '{}', '{}'),
  ('99999999-0000-0000-0000-000000000002', 'someone@test.local', 'authenticated', 'authenticated', '{}', '{}'),
  ('99999999-0000-0000-0000-000000000003', 'new@test.local', 'authenticated', 'authenticated', '{}', '{}');

-- A browser-made key (any 32 bytes) and its wrapped copy.
create function tests.add(p_user uuid, p_role text, p_stores uuid[], p_pin text default '204913', p_org uuid default 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
returns text language sql as $$
  select tests.hint_of(format($f$ select public.add_staff(%L, %L, 'Staff Name', '01012345678', %L, %L, %L,
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $f$,
    p_org, p_user, p_role, p_stores, p_pin));
$$;
-- A session that came from an email link (what accept_invitation asks for).
create function tests.login_by_link(p_user_id uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user_id, 'role', 'authenticated',
    'amr', json_build_array(json_build_object('method', 'otp', 'timestamp', 0)))::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;
create function tests.member_of(p_user uuid) returns uuid language sql security definer as $$
  select id from public.org_members where user_id = p_user;
$$;
create function tests.pull_members(p_register uuid) returns jsonb language sql as $$
  select public.pos_sync_pull(p_register, '', null, null) -> 'members';
$$;
grant usage on schema tests to service_role;
grant execute on all functions in schema tests to authenticated, service_role;

-- ===========================================================================
-- Manager A (branch A1 only): cashiers of A1, nothing more
-- ===========================================================================
select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'manager', '{a1000000-0000-0000-0000-000000000001}'),
  'not_allowed', 'a manager cannot add a manager');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'owner', '{a1000000-0000-0000-0000-000000000001}'),
  'not_allowed', 'a manager cannot add an owner');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'cashier', '{a2000000-0000-0000-0000-000000000002}'),
  'not_allowed', 'a manager cannot add staff to a branch they don''t hold');
select is(tests.add('77777777-0000-0000-0000-000000000002', 'cashier', '{a1000000-0000-0000-0000-000000000001}'),
  'not_allowed', 'nor attach an account someone else made');
select is(tests.add('66666666-6666-6666-6666-666666666666', 'cashier', '{a1000000-0000-0000-0000-000000000001}'),
  'not_allowed', 'nor attach an existing user');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'cashier', '{a1000000-0000-0000-0000-000000000001}', '123456'),
  'weak_pin', 'the initial PIN follows the PIN rules');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'cashier', '{a1000000-0000-0000-0000-000000000001}'),
  'ok', 'a manager adds a PIN-only cashier to their branch');
select tests.logout();

select results_eq($$ select m.role::text, m.kind, m.login, p.full_name, p.phone, mp.must_change, mp.pin_length::int
    from public.org_members m join public.profiles p on p.id = m.user_id join public.member_pins mp on mp.member_id = m.id
    where m.user_id = '77777777-0000-0000-0000-000000000001' $$,
  $$ values ('cashier', 'person', 'pin', 'Staff Name', '01012345678', true, 6) $$,
  'PIN-only cashier with a must-change 6-digit PIN');
select is((select count(*) from private.member_keys k where k.member_id = tests.member_of('77777777-0000-0000-0000-000000000001')
           and k.revoked_at is null), 1::bigint, 'and a key the tills can pull');

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.update_staff(tests.member_of('77777777-0000-0000-0000-000000000001'),
    'Staff Name', null, 'manager', '{a1000000-0000-0000-0000-000000000001}') $$),
  'not_allowed', 'a manager cannot promote a cashier to manager');
select is(tests.hint_of($$ select public.update_staff(tests.member_of('77777777-0000-0000-0000-000000000001'),
    'Staff Name', null, 'owner', '{}') $$),
  'not_allowed', 'nor to owner');
select is(tests.hint_of($$ select public.update_staff('a0000000-0000-0000-0000-0000000000a3', null, null, 'cashier',
    '{a1000000-0000-0000-0000-000000000001,a2000000-0000-0000-0000-000000000002}') $$),
  'not_allowed', 'nor give a branch they don''t hold');
select is(tests.hint_of($$ select public.update_staff('a0000000-0000-0000-0000-0000000000a4', null, null, 'owner', '{}') $$),
  'not_allowed', 'nor make themself owner');
select is(tests.hint_of($$ select public.update_staff('a0000000-0000-0000-0000-0000000000a1', null, null, 'cashier',
    '{a1000000-0000-0000-0000-000000000001}') $$),
  'not_allowed', 'nor touch the owner');
select is(tests.hint_of($$ select public.set_staff_status('a0000000-0000-0000-0000-0000000000a1', false) $$),
  'not_allowed', 'nor deactivate the owner');
select is(tests.hint_of($$ select public.set_staff_status('a0000000-0000-0000-0000-0000000000a4', false) $$),
  'not_allowed', 'nor themself');
select is(tests.hint_of($$ select public.reset_staff_pin('a0000000-0000-0000-0000-0000000000a1', '204913',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'not_allowed', 'nor reset the owner''s PIN');
select is(tests.hint_of($$ select public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x@test.local',
    'manager', '{a1000000-0000-0000-0000-000000000001}') $$), 'not_allowed', 'managers cannot invite');
select is(tests.hint_of($$ select public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a0000000-0000-0000-0000-0000000000a4', 'Org A', '135792') $$), 'not_allowed', 'nor transfer ownership');
select throws_ok($$ insert into public.member_stores (member_id, store_id, org_id) values
    ('a0000000-0000-0000-0000-0000000000a4', 'a2000000-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$,
  '42501', null, 'nor grant themself a branch directly');
select is(tests.hint_of($$ select public.update_staff(tests.member_of('77777777-0000-0000-0000-000000000001'),
    'Renamed Cashier', '01099999999', 'cashier', '{a1000000-0000-0000-0000-000000000001}') $$),
  'ok', 'a manager edits their branch''s cashier');
select tests.logout();

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.add('77777777-0000-0000-0000-000000000001', 'cashier', '{a1000000-0000-0000-0000-000000000001}'),
  'not_allowed', 'a cashier cannot add staff');
select tests.logout();

-- ===========================================================================
-- Owner A
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.add('77777777-0000-0000-0000-000000000002', 'manager', '{a1000000-0000-0000-0000-000000000001}'),
  'ok', 'the owner adds a PIN-only manager');
select is(tests.hint_of($$ select public.update_staff(tests.member_of('77777777-0000-0000-0000-000000000002'),
    'Staff Name', null, 'owner', '{}') $$),
  'not_allowed', 'nobody is made owner by an edit (transfer or invitation only)');
select is(tests.hint_of($$ update public.org_members set role = 'owner' where id = 'a0000000-0000-0000-0000-0000000000a4' $$),
  'ok', 'a direct update runs ...');
select is((select role::text from public.org_members where id = 'a0000000-0000-0000-0000-0000000000a4'), 'manager',
  '... but changes nothing (no update policy)');
select is(tests.hint_of($$ select public.reset_staff_pin('a0000000-0000-0000-0000-0000000000a3', '204913',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'ok', 'the owner resets a cashier''s PIN');
select tests.logout();
select is((select must_change from public.member_pins where member_id = 'a0000000-0000-0000-0000-0000000000a3'), true,
  'a reset PIN must be changed');
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.enroll_till_key('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1',
    'a0000000-0000-0000-0000-0000000000a3', '204913', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    '{"salt":"s","iv":"i","ct":"c","iter":600000}') ->> 'reason', 'must_change',
  'nobody enrolls on a till with a PIN someone else set');
select tests.logout();

-- A key made from a PIN someone else set never signs.
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a3'
           and revoked_at is null and provisional), 1::bigint, 'the reset PIN''s key is provisional');
select is((private.verify_proof('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a3',
    (select key_id from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a3' and revoked_at is null),
    'x', encode(extensions.hmac('x', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'sha256'), 'hex'), now(), null)).key_id,
  null, 'so whoever set the PIN can''t sign as the cashier');

-- The cashier changes it on the till that the session claimed (fixture: cashier A's session holds R1).
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.change_pin_on_till('a1e00000-0000-0000-0000-000000000001',
    'd0000000-0000-4000-8000-0000000000a1', 'a0000000-0000-0000-0000-0000000000a3', '204913', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'unknown_device', 'not from a session that didn''t claim the till');
select tests.logout();
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(public.change_pin_on_till('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1',
    'a0000000-0000-0000-0000-0000000000a1', '258046', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') ->> 'reason',
  'no_pin', 'only a PIN someone else set can be changed on a till (not the owner''s)');
select is(public.change_pin_on_till('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1',
    'a0000000-0000-0000-0000-0000000000a3', '111111', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') ->> 'reason',
  'wrong_pin', 'the current PIN is checked');
select is(public.change_pin_on_till('a1e00000-0000-0000-0000-000000000001', 'd0000000-0000-4000-8000-0000000000a1',
    'a0000000-0000-0000-0000-0000000000a3', '204913', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') ->> 'ok',
  'true', 'the cashier replaces it on the till');
select is(tests.hint_of($$ select public.change_pin_on_till('a1e00000-0000-0000-0000-000000000001',
    'd0000000-0000-4000-8000-00000000ffff', 'a0000000-0000-0000-0000-0000000000a3', '730194', '581037',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'unknown_device', 'only on the register''s current device');
select tests.logout();
select is((select must_change from public.member_pins where member_id = 'a0000000-0000-0000-0000-0000000000a3'), false,
  'and must_change is cleared');

-- ===========================================================================
-- Deactivation: history kept, keys revoked, gone from the till's next pull; an offline sale signed
-- after it is refused at sync, one signed before it still lands (flagged).
-- ===========================================================================
-- the cashier's test key (phase5 fixture) again, after the PIN change above
insert into private.member_keys (key_id, org_id, member_id, user_id, role, secret, wrapped)
values ('cafe0000-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a3', '33333333-3333-3333-3333-333333333333',
        'cashier', decode(tests.test_secret(), 'base64'), '{}');
-- the till has held R1 for an hour (sales can't predate the device's claim)
update public.register_devices set claimed_at = now() - interval '1 hour'
where register_id = 'a1e00000-0000-0000-0000-000000000001';
update private.member_keys set revoked_at = now() - interval '1 hour'
where member_id = 'a0000000-0000-0000-0000-0000000000a3' and wrapped <> '{}' and revoked_at is null;

select tests.login_as('11111111-1111-1111-1111-111111111111');
select ok(tests.pull_members('a1e00000-0000-0000-0000-000000000001') @> '[{"member_id":"a0000000-0000-0000-0000-0000000000a3"}]',
  'the till pulls the cashier');
select ok(tests.pull_members('a1e00000-0000-0000-0000-000000000001') @>
  format('[{"member_id":"%s","must_change":true}]', tests.member_of('77777777-0000-0000-0000-000000000001'))::jsonb,
  'with must_change for a PIN set by someone else');
select is(tests.hint_of($$ select public.set_staff_status('a0000000-0000-0000-0000-0000000000a3', false) $$), 'ok',
  'the owner deactivates the cashier');
select ok(not tests.pull_members('a1e00000-0000-0000-0000-000000000001') @> '[{"member_id":"a0000000-0000-0000-0000-0000000000a3"}]',
  'the next pull no longer has them (the till drops their cached key)');
select is(tests.hint_of($$ select public.complete_order(tests.sale('c9000000-0000-4000-8000-000000000001', 501,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3')
    || '{"acting_key_id":"cafe0000-0000-4000-8000-000000000001"}') $$),
  'bad_proof', 'a sale signed offline after the deactivation is refused at sync (kept by the till as a failure)');
select is(tests.hint_of($$ select public.complete_order(tests.sale('c9000000-0000-4000-8000-000000000002', 502,
    'a5f00000-0000-0000-0000-000000000001',
    '[{"variant_id":"a5000000-0000-0000-0000-000000000002","quantity":1,"unit_price":1000,"tax_rate_bp":0}]', 1000,
    '[{"method":"cash","amount":1000}]', 'a0000000-0000-0000-0000-0000000000a3',
    jsonb_build_object('client_created_at', now() - interval '5 minutes'))
    || '{"acting_key_id":"cafe0000-0000-4000-8000-000000000001"}') $$),
  'ok', 'one signed before it still syncs');
select tests.logout();
select ok((select array_agg(f.kind::text) from public.sync_flags f join public.orders o on o.id = f.order_id
           where o.client_uuid = 'c9000000-0000-4000-8000-000000000002') @> '{member_inactive}',
  'flagged member_inactive for managers');
select is((select count(*) from private.member_keys where member_id = 'a0000000-0000-0000-0000-0000000000a3'
           and revoked_at is null), 0::bigint, 'every key of the deactivated member is revoked');
select is((select status::text from public.org_members where id = 'a0000000-0000-0000-0000-0000000000a3'), 'disabled',
  'the member row is kept (history)');

select tests.login_as('33333333-3333-3333-3333-333333333333');
select is((select count(*) from public.stores), 0::bigint, 'a deactivated user reads nothing anymore');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'not_allowed', 'nor sets a PIN');
select tests.logout();

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.set_staff_status('a0000000-0000-0000-0000-0000000000a3', true) $$), 'ok',
  'and reactivates them');
select tests.logout();
select is((select must_change from public.member_pins where member_id = 'a0000000-0000-0000-0000-0000000000a3'), true,
  'a reactivated member sets a new PIN at their next till (their keys were revoked)');

-- ===========================================================================
-- Pairing
-- ===========================================================================
select tests.login_as('33333333-3333-3333-3333-333333333333');
select is(tests.hint_of($$ select public.create_pairing_code('a1000000-0000-0000-0000-000000000001', null, 'Till', 'R7') $$),
  'not_allowed', 'a cashier cannot make pairing codes');
select tests.logout();

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(tests.hint_of($$ select public.create_pairing_code('a2000000-0000-0000-0000-000000000002', null, 'Till', 'R7') $$),
  'not_allowed', 'nor a manager for a branch they don''t hold');
select is(tests.hint_of($$ select public.create_pairing_code('a1000000-0000-0000-0000-000000000001', null, 'Till', 'R1') $$),
  'code_taken', 'a new register needs a free code');
select (public.create_pairing_code('a1000000-0000-0000-0000-000000000001', null, 'Till 3', 'r3') ->> 'code') as code1 \gset
select ok(:'code1' ~ '^[0-9A-HJKMNP-TV-Z]{8}$', 'an 8-character Crockford code');
select is((select count(*) from public.pairing_codes where register_code = 'R3'), 1::bigint, 'managers see their codes');
select throws_ok(format($$ select public.redeem_pairing_code(%L, '88888888-0000-0000-0000-000000000001', 'k') $$, :'code1'),
  '42501', null, 'only the server (service role) redeems a code');
select tests.logout();

select is((select count(*) from public.pairing_codes where code_hash = private.pairing_hash(:'code1')), 1::bigint,
  'only the hash is stored');

select set_config('role', 'service_role', true);
select is(tests.hint_of(format($$ select public.redeem_pairing_code(%L, '66666666-6666-6666-6666-666666666666', 'k1') $$, :'code1')),
  'not_allowed', 'a person''s account can''t become a device');
select is(public.redeem_pairing_code(lower(substr(:'code1', 1, 4)) || '-' || substr(:'code1', 5),
    '88888888-0000-0000-0000-000000000001', 'k1') ->> 'ok',
  'true', 'the device redeems the code (any case, with a dash)');
select is(public.redeem_pairing_code(:'code1', '88888888-0000-0000-0000-000000000002', 'k1') ->> 'reason',
  'pairing_code_used', 'a code works once');
select tests.logout();

select results_eq($$ select r.name, m.kind, m.login, m.role::text from public.registers r
    join public.org_members m on m.id = r.paired_member_id where r.code = 'R3' $$,
  $$ values ('Till 3', 'device', 'device', 'cashier') $$, 'a new register paired to a device member');
select is((select count(*) from public.audit_log where action = 'register.pair'), 1::bigint, 'pairing is audited');

select tests.login_as('11111111-1111-1111-1111-111111111111');
select (public.create_pairing_code('a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001', null, null)
        ->> 'code') as code2 \gset
select (public.create_pairing_code('a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001', null, null)
        ->> 'code') as code3 \gset
select (public.create_pairing_code('a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001', null, null)
        ->> 'id') as code4id \gset
select lives_ok(format($$ select public.revoke_pairing_code(%L) $$, :'code4id'), 'codes can be revoked');
select tests.logout();
update public.pairing_codes set expires_at = now() - interval '1 second' where code_hash = private.pairing_hash(:'code2');

select set_config('role', 'service_role', true);
select is(public.redeem_pairing_code(:'code2', '88888888-0000-0000-0000-000000000002', 'k2') ->> 'reason',
  'pairing_code_expired', 'an expired code is refused');
select is(public.pairing_precheck(:'code2', 'k2') ->> 'reason', 'pairing_code_expired',
  'the precheck (before any account is made) says the same');
select is(public.pairing_precheck(:'code3', 'k2') ->> 'ok', 'true', 'and passes a good code');
select is(public.redeem_pairing_code('ZZZZZZZZ', '88888888-0000-0000-0000-000000000002', 'k2') ->> 'reason',
  'pairing_code_invalid', 'an unknown code is refused');
select is((select count(*) from (select public.redeem_pairing_code('ZZZZZZZ' || i, '88888888-0000-0000-0000-000000000002', 'k3')
           from generate_series(0, 9) i) x), 10::bigint, 'ten wrong guesses from one client ...');
select is(public.redeem_pairing_code(:'code3', '88888888-0000-0000-0000-000000000002', 'k3') ->> 'reason',
  'try_later', '... and even a right code waits');
select is(public.redeem_pairing_code(:'code3', '88888888-0000-0000-0000-000000000002', 'k4') ->> 'ok',
  'true', 'another client can still pair (existing register R1)');
select tests.logout();
select is((select count(*) from public.register_devices where register_id = 'a1e00000-0000-0000-0000-000000000001'
           and released_at is null), 0::bigint, 'pairing an existing register releases its old device (push-only)');

-- ===========================================================================
-- A device session: reads its branch, syncs, but never acts as itself
-- ===========================================================================
select tests.login_as('88888888-0000-0000-0000-000000000001');
select ok((select count(*) from public.registers) > 0, 'a device reads its branch''s registers');
select is((select count(*) from public.stores where id = 'a2000000-0000-0000-0000-000000000002'), 0::bigint,
  'and nothing of other branches');
select is(tests.hint_of($$ select private.resolve_actor('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a1000000-0000-0000-0000-000000000001', null, '{}', 'x', now()) $$),
  'not_allowed', 'a device cannot act unsigned as itself');
select is(tests.hint_of(format($$ select private.resolve_actor('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a1000000-0000-0000-0000-000000000001', null, '{"acting_member_id":"%s"}', 'x', now()) $$,
    tests.member_of('88888888-0000-0000-0000-000000000001'))),
  'bad_proof', 'nor name itself as the acting member');
select is(tests.hint_of($$ select public.set_my_pin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '730194',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '{"salt":"s","iv":"i","ct":"c","iter":600000}') $$),
  'not_allowed', 'a device has no PIN');
select is(tests.hint_of($$ select public.create_organization('Device Org', 'Main') $$),
  'not_allowed', 'a device cannot start an organization');
select ok(not (select public.pos_sync_pull(r.id, '', null, null) -> 'members' from public.registers r where r.code = 'R3')
  @> format('[{"member_id":"%s"}]', tests.member_of('88888888-0000-0000-0000-000000000001'))::jsonb,
  'devices are never listed as till members');
select tests.logout();

select tests.login_as('88888888-0000-0000-0000-000000000001');
select is(tests.hint_of($$ select public.claim_register('a1e00000-0000-0000-0000-000000000001', gen_random_uuid()) $$),
  'register_unavailable', 'a device claims only its own register');
select is(tests.hint_of($$ select public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', '', null, null) $$),
  'register_unavailable', 'and pulls only its own register');
select is(public.claim_register((select id from public.registers where code = 'R3'), 'dddd0000-0000-4000-8000-000000000001') ->> 'ok',
  'true', 'its own register it claims');
select tests.logout();

-- Re-pairing a register with a new device turns the old one off, unless it holds unsynced rows.
update public.register_devices set pending_count = 2 where device_id = 'dddd0000-0000-4000-8000-000000000001';
select tests.login_as('44444444-4444-4444-4444-444444444444');
select (public.create_pairing_code('a1000000-0000-0000-0000-000000000001', (select id from public.registers where code = 'R3'),
        null, null) ->> 'code') as code5 \gset
select tests.logout();
select set_config('role', 'service_role', true);
select is(public.redeem_pairing_code(:'code5', '88888888-0000-0000-0000-000000000004', 'k5') ->> 'reason',
  'previous_device_pending', 'not while the old device holds unsynced rows');
select tests.logout();
update public.register_devices set pending_count = 0 where device_id = 'dddd0000-0000-4000-8000-000000000001';
select set_config('role', 'service_role', true);
select is(public.redeem_pairing_code(:'code5', '88888888-0000-0000-0000-000000000004', 'k5') ->> 'ok', 'true',
  'then the new device takes over');
select tests.logout();
select is((select status::text from public.org_members where user_id = '88888888-0000-0000-0000-000000000001'), 'disabled',
  'and the replaced device is turned off');

select tests.login_as('77777777-0000-0000-0000-000000000001');
select is(tests.hint_of($$ select public.create_organization('Staff Org', 'Main') $$),
  'not_allowed', 'nor can a PIN-only staff account');
select tests.logout();

select tests.login_as('44444444-4444-4444-4444-444444444444');
select is(public.unpair_device(tests.member_of('88888888-0000-0000-0000-000000000004')) ->> 'ok', 'true',
  'a manager unpairs a device');
select tests.logout();
select tests.login_as('88888888-0000-0000-0000-000000000004');
select is((select count(*) from public.registers), 0::bigint, 'an unpaired device loses every right');
select tests.logout();

-- ===========================================================================
-- Invitations
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select (public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', ' New@Test.Local ', 'manager',
        '{a2000000-0000-0000-0000-000000000002}') ->> 'token') as tok1 \gset
select is((select email from public.invitations where email = 'new@test.local'), 'new@test.local', 'emails are stored lower-case');
select is(tests.hint_of($$ select public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'new@test.local',
    'manager', '{a2000000-0000-0000-0000-000000000002}') $$), 'invitation_exists', 'one pending invitation per email');
select is(tests.hint_of($$ select public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'manager-a@test.local',
    'manager', '{a1000000-0000-0000-0000-000000000001}') $$), 'already_member', 'members aren''t invited');
select is(tests.hint_of($$ select public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'c@test.local',
    'cashier', '{a1000000-0000-0000-0000-000000000001}') $$), 'not_allowed', 'invitations are for managers and owners');
select tests.logout();
update public.invitations set last_sent_at = now() - interval '2 minutes' where email = 'new@test.local';
select tests.login_as('11111111-1111-1111-1111-111111111111');
select (public.resend_invitation((select id from public.invitations where email = 'new@test.local')) ->> 'token') as tok2 \gset
select tests.logout();

select tests.login_as('99999999-0000-0000-0000-000000000003');
select is(public.get_invitation(:'tok1') ->> 'status', 'invalid', 'a resent invitation''s old link is dead');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok1')), 'invitation_invalid',
  'and cannot be accepted');
select results_eq(format($$ select x ->> 'status', x ->> 'org_name', x ->> 'role', (x ->> 'email_matches')::boolean
    from public.get_invitation(%L) x $$, :'tok2'),
  $$ values ('pending', 'Org A', 'manager', true) $$, 'the new link shows the invitation');
select tests.logout();

select tests.login_by_link('99999999-0000-0000-0000-000000000002');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok2')), 'invitation_wrong_account',
  'another account cannot accept it');
select tests.logout();

select tests.login_as('99999999-0000-0000-0000-000000000003');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok2')), 'invitation_reauth',
  'a password session can''t accept (someone may have pre-registered the address)');
select tests.logout();
select tests.login_by_link('99999999-0000-0000-0000-000000000003');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok2')), 'ok', 'the invitee accepts from the email link');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok2')), 'invitation_used', 'once');
select results_eq($$ select m.role::text, m.login, array(select store_id from public.member_stores where member_id = m.id)
    from public.org_members m where m.user_id = '99999999-0000-0000-0000-000000000003' $$,
  $$ values ('manager', 'email', '{a2000000-0000-0000-0000-000000000002}'::uuid[]) $$, 'with the invited role and branches');
select tests.logout();

update public.invitations set expires_at = now() - interval '1 second' where email = 'invitee-a@test.local';
select tests.login_by_link('99999999-0000-0000-0000-000000000001');
select is(tests.hint_of($$ select public.accept_invitation('fixture-token-a') $$), 'invitation_expired',
  'an expired invitation is refused');
select tests.logout();
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.hint_of($$ select public.revoke_invitation('a1a00000-0000-0000-0000-000000000001') $$), 'ok',
  'the owner revokes it');
select tests.logout();
select tests.login_by_link('99999999-0000-0000-0000-000000000001');
select is(tests.hint_of($$ select public.accept_invitation('fixture-token-a') $$), 'invitation_invalid',
  'a revoked invitation is refused');
select tests.logout();

-- ===========================================================================
-- Plan limits (org B on Starter: 3 staff, 2 registers)
-- ===========================================================================
update public.subscriptions set plan_id = (select id from public.plans where code = 'starter')
where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

select tests.login_as('22222222-2222-2222-2222-222222222222');
-- 1 owner + 1 pending invitation
select is(tests.add('77777777-0000-0000-0000-000000000003', 'cashier', '{b1000000-0000-0000-0000-000000000001}', '204913',
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 'ok', 'a second person fits');
select is(tests.add('77777777-0000-0000-0000-000000000004', 'cashier', '{b1000000-0000-0000-0000-000000000001}', '204913',
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 'plan_limit_staff', 'a pending invitation holds the third seat');
select is(tests.hint_of($$ select public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'z@test.local',
    'manager', '{b1000000-0000-0000-0000-000000000001}') $$), 'plan_limit_staff', 'no invitation beyond the plan');
select is(tests.hint_of($$ select public.revoke_invitation('b1a00000-0000-0000-0000-000000000001') $$), 'ok',
  'revoking frees the seat');
select is(tests.add('77777777-0000-0000-0000-000000000004', 'cashier', '{b1000000-0000-0000-0000-000000000001}', '204913',
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 'ok', 'the third person fits');
select is(tests.hint_of(format($$ select public.set_staff_status(%L, false) $$, tests.member_of('77777777-0000-0000-0000-000000000003'))),
  'ok', 'a deactivated member frees a seat');
select is(tests.add('77777777-0000-0000-0000-000000000005', 'cashier', '{b1000000-0000-0000-0000-000000000001}', '204913',
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), 'ok', 'which someone else takes');
select is(tests.hint_of(format($$ select public.set_staff_status(%L, true) $$, tests.member_of('77777777-0000-0000-0000-000000000003'))),
  'plan_limit_staff', 'so reactivating is refused with the plan message');

-- registers: B1/R1 + the fixture code for a new register = 2
select is(tests.hint_of($$ select public.create_pairing_code('b1000000-0000-0000-0000-000000000001', null, 'Till', 'R5') $$),
  'plan_limit_registers', 'a code for a new register counts against the plan');
select is(tests.hint_of($$ select public.revoke_pairing_code((select id from public.pairing_codes
    where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' and register_code = 'RFIX')) $$), 'ok', 'revoking a code frees it');
select (public.create_pairing_code('b1000000-0000-0000-0000-000000000001', null, 'Till 9', 'R9') ->> 'code') as codeb \gset
select is(tests.hint_of($$ insert into public.registers (org_id, store_id, name, code) values
    ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1000000-0000-0000-0000-000000000001', 'R2', 'R2') $$),
  'ok', 'a second register fits');
select is(tests.hint_of($$ insert into public.registers (org_id, store_id, name, code) values
    ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1000000-0000-0000-0000-000000000001', 'R3', 'R3') $$),
  'plan_limit_registers', 'a third is refused');
select is(tests.hint_of($$ update public.registers set is_active = false
    where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' and code = 'R2' $$), 'ok', 'archive one');
select is(tests.hint_of($$ insert into public.registers (org_id, store_id, name, code) values
    ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1000000-0000-0000-0000-000000000001', 'R3', 'R3') $$),
  'ok', 'then another fits');
select is(tests.hint_of($$ update public.registers set is_active = true
    where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' and code = 'R2' $$), 'plan_limit_registers',
  'and reactivating the archived one is refused');
select tests.logout();

select set_config('role', 'service_role', true);
select is(tests.hint_of(format($$ select public.redeem_pairing_code(%L, '88888888-0000-0000-0000-000000000003', 'k9') $$, :'codeb')),
  'plan_limit_registers', 'pairing a new register past the plan is refused');
select tests.logout();

-- ===========================================================================
-- Ownership transfer
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a4',
  'Org B', '258046') ->> 'reason', 'confirm_mismatch', 'the org''s name must be typed back');
select is(public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a4',
  'Org A', '111111') ->> 'reason', 'wrong_pin', 'and the owner''s PIN');
select is(tests.hint_of($$ select public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a0000000-0000-0000-0000-0000000000a3', 'Org A', '258046') $$), 'invalid_target', 'only to a manager');
select is(tests.hint_of(format($$ select public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', %L, 'Org A', '258046') $$,
    tests.member_of('77777777-0000-0000-0000-000000000002'))), 'invalid_target', 'with an email login');
select is(public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a4',
  'Org A', '258046') ->> 'ok', 'true', 'the owner hands the business over');
select is(tests.hint_of($$ select public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a0000000-0000-0000-0000-0000000000a4', 'Org A', '258046') $$), 'not_allowed', 'and is no longer an owner');
select tests.logout();
select results_eq($$ select id::text, role::text, cardinality(private.member_store_ids(id)) from public.org_members
    where id in ('a0000000-0000-0000-0000-0000000000a1', 'a0000000-0000-0000-0000-0000000000a4') order by id $$,
  $$ values ('a0000000-0000-0000-0000-0000000000a1', 'manager', 2), ('a0000000-0000-0000-0000-0000000000a4', 'owner', 0) $$,
  'new owner; the old owner manages every branch');

-- ===========================================================================
-- Audit
-- ===========================================================================
select ok((select array_agg(distinct action) from public.audit_log) @> array['member.add', 'member.update',
  'member.deactivate', 'member.reactivate', 'member.pin_reset', 'member.pin_change', 'register.pair_code',
  'register.pair', 'register.unpair', 'invitation.create', 'invitation.resend', 'invitation.revoke',
  'invitation.accept', 'org.ownership_transfer'], 'every staff action is in the audit log');

select * from finish();
rollback;
