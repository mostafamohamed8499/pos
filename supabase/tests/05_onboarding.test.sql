-- Sign up → create_organization → owner + store + register + 14-day trial.
begin;
\ir fixtures/tenants.psql
select no_plan();

select is((select full_name from public.profiles where id = '66666666-6666-6666-6666-666666666666'), 'Outsider',
  'signup trigger created a profile with the full name');
select is((select preferred_locale from public.profiles where id = '66666666-6666-6666-6666-666666666666'), 'en',
  'signup trigger stored the locale');

select tests.login_as('66666666-6666-6666-6666-666666666666');

create temp table new_org as
  select public.create_organization('متجر التجربة', 'الفرع الرئيسي', '01011111111', 'القاهرة', 'ar') as id;
grant select on new_org to authenticated;

select isnt((select id from new_org), null, 'create_organization returns the org id');

select results_eq($$ select name, default_locale, currency from public.organizations where id = (select id from new_org) $$,
  $$ values ('متجر التجربة'::text, 'ar'::text, 'EGP'::text) $$, 'organization created');

select results_eq($$ select role::text, status::text from public.org_members where org_id = (select id from new_org) $$,
  $$ values ('owner', 'active') $$, 'caller is the active owner');

select results_eq($$ select name, code, phone from public.stores where org_id = (select id from new_org) $$,
  $$ values ('الفرع الرئيسي'::text, 'MAIN'::text, '01011111111'::text) $$, 'first store created');

select results_eq($$ select code from public.registers where org_id = (select id from new_org) $$,
  $$ values ('R1'::text) $$, 'default register created');

select results_eq($$ select s.status::text, p.code, s.trial_ends_at = now() + interval '14 days'
  from public.subscriptions s join public.plans p on p.id = s.plan_id where s.org_id = (select id from new_org) $$,
  $$ values ('trialing', 'starter'::text, true) $$, '14-day trial on the default plan');

select is((select preferred_locale from public.profiles where id = '66666666-6666-6666-6666-666666666666'), 'ar',
  'onboarding locale saved to profile');

select throws_ok($$ select public.create_organization('Second', 'Second store') $$,
  'P0001', 'User already owns an organization', 'one organization per owner');

select tests.logout();

-- The new org is invisible to other tenants.
select tests.login_as('22222222-2222-2222-2222-222222222222');
select is((select count(*) from public.organizations where id = (select id from new_org)), 0::bigint,
  'owner B cannot see the new org');
select tests.logout();

-- Validation and auth
select tests.login_as('22222222-2222-2222-2222-222222222222');
select throws_ok($$ select public.create_organization('Another', 'x') $$,
  'P0001', null, 'existing owner cannot create a second org');
select tests.logout();

insert into auth.users (id, email, aud, role) values
  ('77777777-7777-7777-7777-777777777777', 'new@test.local', 'authenticated', 'authenticated');
select tests.login_as('77777777-7777-7777-7777-777777777777');
select throws_ok($$ select public.create_organization('x', 'Store') $$,
  '23514', null, 'org name must be at least 2 characters');
select is((select count(*) from public.org_members), 0::bigint,
  'failed onboarding leaves no partial data');
select tests.logout();

set local role anon;
select throws_ok($$ select public.create_organization('Anon org', 'Store') $$,
  '42501', null, 'anonymous users cannot create organizations');
reset role;

select * from finish();
rollback;
