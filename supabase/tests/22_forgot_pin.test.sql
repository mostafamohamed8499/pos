-- Forgot PIN: an owner/manager resets their own PIN only from a fresh password sign-in.
begin;
\ir fixtures/tenants.psql
select no_plan();

\set org_a '''aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'''
\set owner_a '''11111111-1111-1111-1111-111111111111'''
\set cashier_a '''33333333-3333-3333-3333-333333333333'''
\set manager_a '''44444444-4444-4444-4444-444444444444'''
\set m_owner '''a0000000-0000-0000-0000-0000000000a1'''
\set m_manager '''a0000000-0000-0000-0000-0000000000a4'''

-- A session whose sign-in method and age are given (p_age_s seconds ago).
create function tests.login_with(p_user_id uuid, p_method text, p_age_s integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user_id, 'role', 'authenticated', 'aal', 'aal1',
    'amr', json_build_array(json_build_object('method', p_method, 'timestamp', extract(epoch from now())::bigint - p_age_s)))::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;
create function tests.reset_hint(p_member uuid, p_pin text default '482915') returns text language plpgsql as $$
declare
  v_hint text;
begin
  perform public.reset_my_pin_with_password('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', p_member, p_pin,
    tests.test_secret(), tests.test_wrapped());
  return 'ok';
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return coalesce(nullif(v_hint, ''), sqlstate || ': ' || sqlerrm);
end;
$$;

-- The owner has a PIN, a lockout in progress and a live key.
insert into public.member_pins (member_id, org_id, pin_hash, pin_length, failed_attempts, locked_until)
values (:m_owner, :org_a, extensions.crypt('135790', extensions.gen_salt('bf', 4)), 6, 5, now() + interval '15 minutes')
on conflict (member_id) do update set pin_hash = excluded.pin_hash, failed_attempts = 5, locked_until = excluded.locked_until;
delete from private.member_keys where member_id = :m_owner;
insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped)
values (:org_a, :m_owner, :owner_a, 'owner', decode(tests.test_secret(), 'base64'), tests.test_wrapped());

-- Not from a password re-entry: refused.
select tests.login_as(:owner_a);
select is(tests.reset_hint(:m_owner), 'reauth_required', 'an ordinary session (no amr) cannot reset the PIN');
select tests.logout();
select tests.login_with(:owner_a, 'otp', 10);
select is(tests.reset_hint(:m_owner), 'reauth_required', 'an email-link session is not a password re-entry');
select tests.logout();
select tests.login_with(:owner_a, 'password', 900);
select is(tests.reset_hint(:m_owner), 'reauth_required', 'a password sign-in from 15 minutes ago is too old');
select tests.logout();
select ok((select failed_attempts = 5 and locked_until is not null from public.member_pins where member_id = :m_owner),
  'refusals leave the PIN and its lockout untouched');

-- Fresh password sign-in, but for someone else's name on the lock screen, or a weak PIN.
select tests.login_with(:owner_a, 'password', 5);
select is(tests.reset_hint(:m_manager), 'not_this_person', 'a password resets only its own member''s PIN');
select is(tests.reset_hint(:m_owner, '111111'), 'weak_pin', 'the new PIN must be strong');
select is(tests.reset_hint(:m_owner), 'ok', 'the owner resets their PIN after re-entering the password');
select tests.logout();

select ok((select failed_attempts = 0 and locked_until is null and must_change = false and pin_length = 6
           and pin_hash = extensions.crypt('482915', pin_hash) from public.member_pins where member_id = :m_owner),
  'the new PIN is stored and the lockout cleared');
select is((select count(*) from private.member_keys where member_id = :m_owner and revoked_at is null), 1::bigint,
  'one live key: the old ones are revoked');
select is((select count(*) from private.member_keys where member_id = :m_owner and revoked_at is not null), 1::bigint,
  'the key from the forgotten PIN is revoked');
select is((select count(*) from public.audit_log where action = 'pin.reset_by_password' and entity_id = :m_owner
           and actor_id = :owner_a), 1::bigint, 'the reset is audited');

-- Managers may; cashiers are sent to a manager, whatever their session.
select tests.login_with(:manager_a, 'password', 5);
select is(tests.reset_hint(:m_manager), 'ok', 'a manager resets their own PIN the same way');
select tests.logout();
select tests.login_with(:cashier_a, 'password', 5);
select is(tests.reset_hint('a0000000-0000-0000-0000-0000000000a3'), 'ask_manager', 'a cashier is told to ask a manager');
select tests.logout();
select is((select count(*) from public.audit_log where action = 'pin.reset_by_password'
           and entity_id = 'a0000000-0000-0000-0000-0000000000a3'), 0::bigint, 'and nothing was reset');

-- A PIN-only manager has no password of their own.
-- (login is fixed for life by a trigger: skipped here to stage the case.)
set session_replication_role = replica;
update public.org_members set login = 'pin' where id = :m_manager;
set session_replication_role = origin;
select tests.login_with(:manager_a, 'password', 5);
select is(tests.reset_hint(:m_manager), 'ask_manager', 'PIN-only staff cannot use the password path');
select tests.logout();

-- Deactivated members and other orgs.
set session_replication_role = replica;
update public.org_members set login = 'email', status = 'disabled' where id = :m_manager;
set session_replication_role = origin;
select tests.login_with(:manager_a, 'password', 5);
select is(tests.reset_hint(:m_manager), 'not_this_person', 'a deactivated member is refused');
select tests.logout();
select tests.login_with('22222222-2222-2222-2222-222222222222', 'password', 5);
select is(tests.reset_hint(:m_owner), 'not_this_person', 'another org''s owner cannot reset this org''s owner');
select tests.logout();

select * from finish();
rollback;
