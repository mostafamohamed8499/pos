-- Super admin reads every org but does not write shop data.
begin;
\ir fixtures/tenants.psql
select no_plan();

select tests.login_as('55555555-5555-5555-5555-555555555555', 'aal2');

select cmp_ok(tests.visible_count(t, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), '>', 0::bigint,
              format('super admin reads org A %s', t))
from tests.tenant_tables() t;

select cmp_ok(tests.visible_count(t, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'), '>', 0::bigint,
              format('super admin reads org B %s', t))
from tests.tenant_tables() t where t <> 'member_stores'; -- org B has no branch-scoped members

select is(tests.update_count('orders', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'super admin cannot edit orders');
select is(tests.update_count('products', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'super admin cannot edit products');

select throws_ok($$ insert into public.orders (org_id, store_id, register_id, client_uuid, receipt_number, created_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
          'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'SA-1', '55555555-5555-5555-5555-555555555555') $$,
  '42501', null, 'super admin cannot create orders');

select results_eq($$ with u as (update public.subscriptions set status = 'active'
  where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'super admin changes subscriptions only through the audited RPCs');

select results_eq($$ with u as (update public.plans set price_monthly = 35000 where code = 'starter' returning 1)
  select count(*) from u $$,
  $$ values (0::bigint) $$, 'super admin changes plans only through admin_save_plan');

select tests.logout();

-- Regular owners cannot touch billing.
select tests.login_as('11111111-1111-1111-1111-111111111111');
select is(tests.update_count('subscriptions', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), 0::bigint,
  'owner cannot change their own subscription');
select results_eq($$ with u as (update public.plans set price_monthly = 0 returning 1) select count(*) from u $$,
  $$ values (0::bigint) $$, 'owner cannot change plans');
select is_empty($$ select user_id from public.platform_admins $$, 'owner cannot list platform admins');
select tests.logout();

select * from finish();
rollback;
