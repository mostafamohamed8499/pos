-- 0009 Onboarding: profile creation on signup + atomic organization bootstrap RPC.

-- ---------------------------------------------------------------------------
-- New auth user → profile row
-- ---------------------------------------------------------------------------
create function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name, preferred_locale)
  values (
    new.id,
    nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
    case when new.raw_user_meta_data ->> 'locale' = 'en' then 'en' else 'ar' end
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

-- ---------------------------------------------------------------------------
-- create_organization: sign up → org → owner → first store → register → trial.
-- One transaction; either everything is created or nothing is.
-- ---------------------------------------------------------------------------
create function public.create_organization(
  p_org_name text,
  p_store_name text,
  p_store_phone text default null,
  p_store_address text default null,
  p_locale text default 'ar'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  v_store_id uuid;
  v_plan public.plans%rowtype;
  v_locale text := case when p_locale = 'en' then 'en' else 'ar' end;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  -- One organization per account for now (multi-org comes with invitations).
  if exists (
    select 1 from public.org_members m
    where m.user_id = v_user_id and m.role = 'owner'
  ) then
    raise exception 'User already owns an organization' using errcode = 'P0001', hint = 'already_has_organization';
  end if;

  select * into v_plan from public.plans where is_default and is_active limit 1;
  if not found then
    raise exception 'No default plan configured' using errcode = 'P0001';
  end if;

  insert into public.organizations (name, slug, default_locale, created_by)
  values (
    btrim(p_org_name),
    'org-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
    v_locale,
    v_user_id
  )
  returning id into v_org_id;

  insert into public.org_members (org_id, user_id, role)
  values (v_org_id, v_user_id, 'owner');

  insert into public.stores (org_id, name, code, phone, address)
  values (v_org_id, btrim(p_store_name), 'MAIN', nullif(btrim(p_store_phone), ''), nullif(btrim(p_store_address), ''))
  returning id into v_store_id;

  insert into public.registers (org_id, store_id, name, code)
  values (v_org_id, v_store_id, case when v_locale = 'en' then 'Register 1' else 'كاشير 1' end, 'R1');

  insert into public.subscriptions (org_id, plan_id, status, trial_ends_at)
  values (v_org_id, v_plan.id, 'trialing', now() + make_interval(days => v_plan.trial_days));

  update public.profiles set preferred_locale = v_locale where id = v_user_id;

  return v_org_id;
end;
$$;

revoke all on function public.create_organization(text, text, text, text, text) from public, anon;
grant execute on function public.create_organization(text, text, text, text, text) to authenticated;

-- Re-apply private function grants for functions defined in this migration.
revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
