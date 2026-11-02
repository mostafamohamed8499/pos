-- Every table must have RLS enabled + forced and at least one policy; anon gets nothing.
begin;
\ir fixtures/tenants.psql
select no_plan();

select is_empty(
  $$ select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
       and not (c.relrowsecurity and c.relforcerowsecurity) $$,
  'every public table has RLS enabled and forced'
);

select is_empty(
  $$ select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
       and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) $$,
  'every public table has at least one policy'
);

select is_empty(
  $$ select table_name || ':' || privilege_type from information_schema.role_table_grants
     where grantee = 'anon' and table_schema = 'public' $$,
  'anon has no privileges on any public table'
);

select is_empty(
  $$ select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'private' and has_function_privilege('anon', p.oid, 'execute') $$,
  'anon cannot execute any private helper'
);

select ok(
  not has_function_privilege('anon', 'public.create_organization(text, text, text, text, text)', 'execute'),
  'anon cannot execute create_organization'
);

select is_empty(
  $$ select tablename from pg_policies where schemaname = 'public' and 'anon' = any (roles) $$,
  'no policy targets anon'
);

-- Every table in the tenant list exists (guards against a renamed table silently
-- dropping out of the isolation tests).
select has_table('public', t, format('tenant table %s exists', t)) from tests.tenant_tables() t;

-- Every public table except platform-level ones is covered by the isolation tests.
select is_empty(
  $$ select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and c.relname not in (select tests.tenant_tables())
       and c.relname not in ('profiles', 'platform_admins', 'plans', 'platform_settings') $$,
  'every org-scoped table is covered by tenant isolation tests'
);

select * from finish();
rollback;
