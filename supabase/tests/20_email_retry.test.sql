-- Email retry job: backoff between tries, dead letters after 8, super admin list + retry (MFA only, audited).
begin;
\ir fixtures/tenants.psql
select no_plan();

\set org_a '''aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'''
\set owner_a '''11111111-1111-1111-1111-111111111111'''
\set admin '''55555555-5555-5555-5555-555555555555'''

select is(private.email_retry_delay(d), want, format('delay after %s tries', d))
from (values (1, interval '5 minutes'), (2, interval '15 minutes'), (3, interval '1 hour'), (4, interval '4 hours'),
             (5, interval '12 hours'), (7, interval '12 hours')) v(d, want);

delete from private.email_outbox;
insert into private.email_outbox (id, org_id, to_user_id, kind, data) values
  ('e0000000-0000-4000-8000-000000000001', :org_a, :owner_a, 'owner_added', '{}');

-- First claim takes it; a failure pushes the next try 5 minutes out.
select is((select count(*) from public.claim_pending_emails(10)), 1::bigint, 'a due email is claimed');
select public.mark_email_sent('e0000000-0000-4000-8000-000000000001', 'smtp');
select ok((select next_attempt_at between now() + interval '4 minutes' and now() + interval '6 minutes'
           and claimed_until is null from private.email_outbox), 'a failure waits 5 minutes');
select is((select count(*) from public.claim_pending_emails(10)), 0::bigint, 'not claimed before it is due');

-- Due again: claimed, second failure waits 15 minutes.
update private.email_outbox set next_attempt_at = now() - interval '1 second';
select is((select count(*) from public.claim_pending_emails(10)), 1::bigint, 'claimed again once due');
select public.mark_email_sent('e0000000-0000-4000-8000-000000000001', 'smtp');
select ok((select next_attempt_at > now() + interval '14 minutes' from private.email_outbox),
  'the second failure waits 15 minutes');

-- After 8 tries it is dead: never claimed, listed for admins.
update private.email_outbox set attempts = 8, next_attempt_at = now() - interval '1 second';
select is((select count(*) from public.claim_pending_emails(10)), 0::bigint, 'a dead email is not claimed');

-- A sent email stays sent (a late failure report changes nothing).
insert into private.email_outbox (id, org_id, to_user_id, kind, data) values
  ('e0000000-0000-4000-8000-000000000002', :org_a, :owner_a, 'owner_added', '{}');
select is((select count(*) from public.claim_pending_emails(10)), 1::bigint, 'the second email is claimed');
select public.mark_email_sent('e0000000-0000-4000-8000-000000000002');
select public.mark_email_sent('e0000000-0000-4000-8000-000000000002', 'late');
select ok((select sent_at is not null and last_error is null from private.email_outbox
           where id = 'e0000000-0000-4000-8000-000000000002'), 'a sent email is never marked failed');

-- Server-only functions stay out of reach of signed-in users.
select tests.login_as(:owner_a);
select throws_ok($$ select * from public.claim_pending_emails(1) $$, '42501', null, 'owners cannot claim emails');
select throws_ok($$ select public.admin_failed_emails() $$, '42501', null, 'owners cannot list failed emails');
select throws_ok($$ select public.admin_retry_email('e0000000-0000-4000-8000-000000000001') $$, '42501', null,
  'owners cannot retry emails');
select tests.logout();

select tests.login_as(:admin);
select throws_ok($$ select public.admin_failed_emails() $$, '42501', null, 'super admin without MFA: no list');
select tests.logout();

select tests.login_as(:admin, 'aal2');
select is(jsonb_array_length(public.admin_failed_emails()), 1, 'the admin sees the one failed email');
select is((public.admin_failed_emails() -> 0 ->> 'dead')::boolean, true, 'marked dead');
select is(public.admin_failed_emails() -> 0 ->> 'to_email', 'owner-a@test.local', 'with its recipient');
select lives_ok($$ select public.admin_retry_email('e0000000-0000-4000-8000-000000000001') $$, 'admin retries it');
select throws_ok($$ select public.admin_retry_email('e0000000-0000-4000-8000-000000000002') $$, 'P0001', 'Not found',
  'a sent email cannot be retried');
select tests.logout();

select ok((select attempts = 0 and next_attempt_at <= now() from private.email_outbox
           where id = 'e0000000-0000-4000-8000-000000000001'), 'retry resets the tries and makes it due');
select is((select count(*) from public.audit_log where action = 'platform.email_retry'
           and entity_id = 'e0000000-0000-4000-8000-000000000001' and org_id = :org_a), 1::bigint, 'retry is audited');
select is((select count(*) from public.claim_pending_emails(10)), 1::bigint, 'the retried email goes out again');

-- A send that crashed every time (8 claims, never marked): still listed for admins, and retryable.
insert into private.email_outbox (id, org_id, to_user_id, kind, data, attempts) values
  ('e0000000-0000-4000-8000-000000000003', :org_a, :owner_a, 'owner_added', '{}', 8);
-- An email being sent right now (claimed) that failed before.
insert into private.email_outbox (id, org_id, to_user_id, kind, data, attempts, last_error, claimed_until) values
  ('e0000000-0000-4000-8000-000000000004', :org_a, :owner_a, 'owner_added', '{}', 2, 'smtp', now() + interval '5 minutes');

select tests.login_as(:admin, 'aal2');
select ok(exists(select 1 from jsonb_array_elements(public.admin_failed_emails()) e
                 where e ->> 'id' = 'e0000000-0000-4000-8000-000000000003' and (e ->> 'dead')::boolean),
  'an email that used up its tries without a recorded error is listed');
select lives_ok($$ select public.admin_retry_email('e0000000-0000-4000-8000-000000000004') $$,
  'admin retries an email that is being sent');
select tests.logout();

select ok((select claimed_until > now() and attempts = 0 from private.email_outbox
           where id = 'e0000000-0000-4000-8000-000000000004'), 'a retry keeps the running send''s claim');
select is((select count(*) from public.claim_pending_emails(10) where id = 'e0000000-0000-4000-8000-000000000004'),
  0::bigint, 'so it is not sent twice');

select * from finish();
rollback;
