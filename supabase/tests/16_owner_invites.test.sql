-- Owner protection (PIN, primary owner, last owner, email notice, audit) and invitations that make
-- no account until they are accepted.
begin;
\ir fixtures/tenants.psql
\ir fixtures/phase5.psql
select no_plan();

insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data) values
  ('12121212-0000-0000-0000-000000000001', 'co-owner@test.local', 'authenticated', 'authenticated', '{}', '{"full_name":"Co Owner"}'),
  ('12121212-0000-0000-0000-000000000002', 'third-owner@test.local', 'authenticated', 'authenticated', '{}', '{"full_name":"Third Owner"}');
-- Two more owners of org A (as if they accepted owner invitations), each with a 6-digit PIN.
insert into public.org_members (id, org_id, user_id, role) values
  ('a0000000-0000-0000-0000-0000000000c1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '12121212-0000-0000-0000-000000000001', 'owner'),
  ('a0000000-0000-0000-0000-0000000000c2', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '12121212-0000-0000-0000-000000000002', 'owner');
insert into public.member_pins (member_id, org_id, pin_hash, pin_length) values
  ('a0000000-0000-0000-0000-0000000000c1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', extensions.crypt('604918', extensions.gen_salt('bf', 4)), 6),
  ('a0000000-0000-0000-0000-0000000000c2', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', extensions.crypt('730194', extensions.gen_salt('bf', 4)), 6);

create function tests.login_by_link(p_user_id uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user_id, 'role', 'authenticated',
    'amr', json_build_array(json_build_object('method', 'otp', 'timestamp', 0)))::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;
create function tests.reason(p jsonb) returns text language sql as $$ select coalesce(p ->> 'reason', 'ok') $$;
grant usage on schema tests to service_role;
grant execute on all functions in schema tests to authenticated, service_role;

-- ===========================================================================
-- The primary owner
-- ===========================================================================
select is((select primary_owner_member_id from public.organizations where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  'a0000000-0000-0000-0000-0000000000a1'::uuid, 'the first owner is the primary owner');
select is((select primary_owner_member_id from public.organizations where id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
  'b0000000-0000-0000-0000-0000000000b2'::uuid, 'in every organization');

select tests.login_as('12121212-0000-0000-0000-000000000001');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000a1', false, '604918')), 'primary_owner',
  'a co-owner cannot deactivate the primary owner, even with their PIN');
select is(tests.reason(public.update_staff('a0000000-0000-0000-0000-0000000000a1', null, null, 'manager',
    '{a1000000-0000-0000-0000-000000000001}', '604918')), 'primary_owner', 'nor demote them');
select is(tests.hint_of($$ update public.organizations set primary_owner_member_id = 'a0000000-0000-0000-0000-0000000000c1'
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' $$), 'not_allowed', 'nor make themself the primary owner');
select tests.logout();
select is(tests.hint_of($$ update public.org_members set status = 'disabled'
    where id = 'a0000000-0000-0000-0000-0000000000a1' $$), 'primary_owner', 'not even by SQL');

-- ===========================================================================
-- Another owner: the acting owner's PIN, every attempt audited, an email to the affected owner
-- ===========================================================================
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000c1', false)), 'pin_required',
  'deactivating another owner needs the acting owner''s PIN');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000c1', false, '111111')), 'wrong_pin',
  'a wrong PIN is refused');
select is(tests.reason(public.update_staff('a0000000-0000-0000-0000-0000000000c1', null, null, 'manager',
    '{a1000000-0000-0000-0000-000000000001}', null)), 'pin_required', 'so does demoting one');
select tests.logout();
select is((select count(*) from public.audit_log where action = 'owner.change_refused'), 5::bigint,
  'every refused owner change is audited');
select is((select count(*) from public.audit_log where action = 'pin.failed'
           and entity_id = 'a0000000-0000-0000-0000-0000000000a1'), 1::bigint, 'and the wrong PIN counts toward the lockout');
select is((select status::text from public.org_members where id = 'a0000000-0000-0000-0000-0000000000c1'), 'active',
  'nothing changed');

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.reason(public.update_staff('a0000000-0000-0000-0000-0000000000c1', null, null, 'manager',
    '{a1000000-0000-0000-0000-000000000001}', '258046')), 'ok', 'with their PIN the primary owner demotes a co-owner');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000c2', false, '258046')), 'ok',
  'and deactivates another');
select tests.logout();
-- Giving owner rights back is PIN-confirmed too, and the primary owner is told.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000c2', true)), 'pin_required',
  'reactivating an owner needs the PIN');
select tests.logout();
select results_eq($$ select role::text, status::text from public.org_members
    where id in ('a0000000-0000-0000-0000-0000000000c1', 'a0000000-0000-0000-0000-0000000000c2') order by id $$,
  $$ values ('manager', 'active'), ('owner', 'disabled') $$, 'the changes landed');
select results_eq($$ select action from public.audit_log where action in ('owner.demote', 'owner.deactivate') order by id $$,
  $$ values ('owner.demote'), ('owner.deactivate') $$, 'and are audited');
select results_eq($$ select e.kind, u.email::text from private.email_outbox e join auth.users u on u.id = e.to_user_id
    order by e.kind desc $$,
  $$ values ('owner_demoted', 'co-owner@test.local'), ('owner_deactivated', 'third-owner@test.local') $$,
  'each affected owner gets an email');

-- The server sends them (service role only).
select tests.login_as('11111111-1111-1111-1111-111111111111');
select throws_ok($$ select * from public.claim_pending_emails() $$, '42501', null, 'nor can an owner');
select tests.logout();
select set_config('role', 'service_role', true);
select is((select count(*) from public.claim_pending_emails()), 2::bigint, 'the server claims them');
select is((select count(*) from public.claim_pending_emails()), 0::bigint, 'a claimed email isn''t claimed again for 5 minutes');
select tests.logout();
update private.email_outbox set claimed_until = null;
select set_config('role', 'service_role', true);
select is((select count(*) from public.claim_pending_emails()), 2::bigint, 'after the lease it can be claimed again');
select tests.logout();
create temp table sent as select id from private.email_outbox;
grant select on sent to service_role;
select set_config('role', 'service_role', true);
select public.mark_email_sent(e.id) from sent e;
select is((select count(*) from public.claim_pending_emails()), 0::bigint, 'then they are done');
select tests.logout();

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.reason(public.set_staff_status('a0000000-0000-0000-0000-0000000000c2', true, '258046')), 'ok',
  'with the PIN an owner is reactivated');
select tests.logout();
select is((select count(*) from private.email_outbox e join public.org_members m on m.user_id = e.to_user_id
           where e.kind = 'owner_added' and m.id = 'a0000000-0000-0000-0000-0000000000a1'), 0::bigint,
  'the primary owner did it, so nobody else is told');
select ok((select count(*) from public.audit_log where action = 'owner.reactivate') = 1, 'audited');

-- Inviting an owner needs the PIN.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.reason(public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'new-owner@test.local', 'owner', '{}')),
  'pin_required', 'inviting an owner needs the PIN');
select is(tests.reason(public.create_invitation('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'new-owner@test.local', 'owner', '{}', '258046')),
  'ok', 'with it the invitation goes out');
select tests.logout();

-- ===========================================================================
-- The last owner, and the primary owner's transfer
-- ===========================================================================
-- Only the founding owner is left as an owner for this check (the co-owner reactivated above steps down).
update public.org_members set status = 'disabled' where id = 'a0000000-0000-0000-0000-0000000000c2';
select is(tests.hint_of($$ update public.organizations set primary_owner_member_id = null
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  update public.org_members set role = 'manager' where id = 'a0000000-0000-0000-0000-0000000000a1' $$),
  'P0001: An organization must keep at least one active owner', 'the last owner can never be removed');

select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(public.transfer_ownership('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a0000000-0000-0000-0000-0000000000a4',
  'Org A', '258046') ->> 'ok', 'true', 'the primary owner transfers ownership');
select tests.logout();
select is((select primary_owner_member_id from public.organizations where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  'a0000000-0000-0000-0000-0000000000a4'::uuid, 'and the new owner is the primary owner');

-- ===========================================================================
-- Invitations: no account until accepted
-- ===========================================================================
select tests.login_as('22222222-2222-2222-2222-222222222222');
select (public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'brand-new@test.local', 'manager',
        '{b1000000-0000-0000-0000-000000000001}')::text) as inv \gset
select tests.logout();
select is((select count(*) from auth.users where email = 'brand-new@test.local'), 0::bigint,
  'sending an invitation makes no account');
select ok((:'inv')::jsonb ? 'verify' and (:'inv')::jsonb ->> 'org_name' = 'Org B' and (:'inv')::jsonb ->> 'role' = 'manager',
  'the server gets the email-only secret and what the email says');
select is((select count(*) from public.invitations where verify_hash = extensions.digest((:'inv')::jsonb ->> 'verify', 'sha256')),
  1::bigint, 'stored as a hash');

select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok(format($$ select public.invitation_lookup(%L, %L) $$, (:'inv')::jsonb ->> 'token', (:'inv')::jsonb ->> 'verify'),
  '42501', null, 'only the server looks invitations up by token');
select tests.logout();

select set_config('role', 'service_role', true);
select results_eq(format($$ select x ->> 'status', (x ->> 'has_account')::boolean, (x ->> 'verified')::boolean
    from public.invitation_lookup(%L, %L) x $$, (:'inv')::jsonb ->> 'token', (:'inv')::jsonb ->> 'verify'),
  $$ values ('pending', false, true) $$, 'the emailed link: pending, no account yet, mailbox proven');
select is(public.invitation_lookup((:'inv')::jsonb ->> 'token', null) ->> 'verified', 'false',
  'a link copied without the email secret proves nothing');
select tests.logout();

-- The server makes the account on accept, then the invitee joins.
insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data) values
  ('13131313-0000-0000-0000-000000000001', 'brand-new@test.local', 'authenticated', 'authenticated', '{}', '{}'),
  ('13131313-0000-0000-0000-000000000002', 'someone-else@test.local', 'authenticated', 'authenticated', '{}', '{}');
update auth.users set created_at = now() where id = '13131313-0000-0000-0000-000000000001';
update auth.users set created_at = now() - interval '1 hour' where id = '13131313-0000-0000-0000-000000000002';
select set_config('role', 'service_role', true);
select is(tests.hint_of(format($$ select public.accept_invitation_new_account(%L, 'wrong', '13131313-0000-0000-0000-000000000001') $$,
    (:'inv')::jsonb ->> 'token')), 'invitation_reauth', 'not without the emailed secret');
select is(tests.hint_of(format($$ select public.accept_invitation_new_account(%L, %L, '13131313-0000-0000-0000-000000000002') $$,
    (:'inv')::jsonb ->> 'token', (:'inv')::jsonb ->> 'verify')), 'not_allowed', 'nor for another address''s account');
select is(tests.hint_of(format($$ select public.accept_invitation_new_account(%L, %L, '13131313-0000-0000-0000-000000000001') $$,
    (:'inv')::jsonb ->> 'token', (:'inv')::jsonb ->> 'verify')), 'ok', 'the new account joins from the emailed link');
select is(tests.hint_of(format($$ select public.accept_invitation_new_account(%L, %L, '13131313-0000-0000-0000-000000000001') $$,
    (:'inv')::jsonb ->> 'token', (:'inv')::jsonb ->> 'verify')), 'invitation_used', 'once');
select tests.logout();
select results_eq($$ select m.role::text, m.login from public.org_members m
    where m.user_id = '13131313-0000-0000-0000-000000000001' $$, $$ values ('manager', 'email') $$, 'as an email manager');
select is((select count(*) from public.audit_log where action = 'invitation.accept'
           and new_data ->> 'new_account' = 'true'), 1::bigint, 'audited as a new account');

-- A shared link: a fresh emailed secret (once a minute); the old one stops working.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select (public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'shared@test.local', 'manager',
        '{b1000000-0000-0000-0000-000000000001}')::text) as inv2 \gset
select tests.logout();
select set_config('role', 'service_role', true);
select is(tests.hint_of(format($$ select public.new_invitation_verification(%L) $$, (:'inv2')::jsonb ->> 'token')),
  'too_soon', 'at most once a minute');
select tests.logout();
update public.invitations set last_sent_at = now() - interval '2 minutes' where email = 'shared@test.local';
select set_config('role', 'service_role', true);
select (public.new_invitation_verification((:'inv2')::jsonb ->> 'token') ->> 'verify') as v2 \gset
select is(public.invitation_lookup((:'inv2')::jsonb ->> 'token', (:'inv2')::jsonb ->> 'verify') ->> 'verified', 'false',
  'the earlier emailed secret stops working');
select is(public.invitation_lookup((:'inv2')::jsonb ->> 'token', :'v2') ->> 'verified', 'true', 'the new one works');
select tests.logout();
update public.invitations set sent_count = 10, last_sent_at = now() - interval '2 minutes' where email = 'shared@test.local';
select set_config('role', 'service_role', true);
select is(tests.hint_of(format($$ select public.new_invitation_verification(%L) $$, (:'inv2')::jsonb ->> 'token')),
  'too_many_emails', 'at most 10 emails per invitation');
select tests.logout();
select is((select count(*) from auth.users where email = 'shared@test.local'), 0::bigint, 'still no account');

-- An existing account keeps the signed-in path (email-link session).
select tests.login_as('22222222-2222-2222-2222-222222222222');
select (public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'outsider@test.local', 'manager',
        '{b1000000-0000-0000-0000-000000000001}') ->> 'token') as tok3 \gset
select tests.logout();
select set_config('role', 'service_role', true);
select is(public.invitation_lookup(:'tok3', null) ->> 'has_account', 'true', 'an existing account is recognised');
select tests.logout();
select tests.login_by_link('66666666-6666-6666-6666-666666666666');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok3')), 'ok', 'and accepts from an email-link session');
select tests.logout();

-- A deactivated member who comes back by invitation sets a new PIN at their next till.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.reason(public.set_staff_status((select id from public.org_members where user_id = '66666666-6666-6666-6666-666666666666'
    and org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), false)), 'ok', 'the outsider is deactivated');
select tests.logout();
insert into public.member_pins (member_id, org_id, pin_hash, pin_length)
select id, org_id, 'x', 6 from public.org_members where user_id = '66666666-6666-6666-6666-666666666666' and org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
select tests.login_as('22222222-2222-2222-2222-222222222222');
select (public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'outsider@test.local', 'manager',
        '{b1000000-0000-0000-0000-000000000001}') ->> 'token') as tok4 \gset
select tests.logout();
select tests.login_by_link('66666666-6666-6666-6666-666666666666');
select is(tests.hint_of(format($$ select public.accept_invitation(%L) $$, :'tok4')), 'ok', 'and rejoins by invitation');
select tests.logout();
select is((select mp.must_change from public.member_pins mp join public.org_members m on m.id = mp.member_id
           where m.user_id = '66666666-6666-6666-6666-666666666666' and m.org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), true,
  'with a PIN change required');

-- At most 30 invitations a day per organization.
insert into public.audit_log (org_id, action, entity) select 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'invitation.create', 'invitations'
from generate_series(1, 30);
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is(tests.hint_of($$ select public.create_invitation('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'spam@test.local', 'manager',
    '{b1000000-0000-0000-0000-000000000001}') $$), 'too_many_invitations', 'invitations are capped per day');
select tests.logout();

select * from finish();
rollback;
