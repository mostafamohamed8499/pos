-- 0002 Tenancy: profiles, platform admins, organizations, members, stores, registers,
-- branch access, and the RLS helper functions.

-- ---------------------------------------------------------------------------
-- profiles (1:1 with auth.users, created by trigger in 0009)
-- ---------------------------------------------------------------------------
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text,
  phone text,
  preferred_locale text not null default 'ar' check (preferred_locale in ('ar', 'en')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- platform_admins: source of truth for super_admin. Managed with SQL only.
-- ---------------------------------------------------------------------------
create table public.platform_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- organizations
-- ---------------------------------------------------------------------------
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 100),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  default_locale text not null default 'ar' check (default_locale in ('ar', 'en')),
  currency text not null default 'EGP' check (currency = 'EGP'),
  timezone text not null default 'Africa/Cairo',
  prices_include_tax boolean not null default true,
  settings jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users (id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- org_members
-- ---------------------------------------------------------------------------
create table public.org_members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.org_role not null,
  status public.member_status not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, user_id),
  unique (id, org_id)
);
create index org_members_user_id_idx on public.org_members (user_id);

-- ---------------------------------------------------------------------------
-- stores (branches)
-- ---------------------------------------------------------------------------
create table public.stores (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  code text not null check (code ~ '^[A-Z0-9]{1,10}$'),
  address text,
  phone text,
  receipt_header text,
  receipt_footer text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, code),
  unique (id, org_id)
);

-- ---------------------------------------------------------------------------
-- member_stores: which branches a manager/cashier may access.
-- Owners implicitly access every branch of their org.
-- ---------------------------------------------------------------------------
create table public.member_stores (
  member_id uuid not null,
  store_id uuid not null,
  org_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (member_id, store_id),
  foreign key (member_id, org_id) references public.org_members (id, org_id) on delete cascade,
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index member_stores_store_id_idx on public.member_stores (store_id);
create index member_stores_org_id_idx on public.member_stores (org_id);

-- ---------------------------------------------------------------------------
-- registers (devices / tills)
-- ---------------------------------------------------------------------------
create table public.registers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  name text not null check (char_length(btrim(name)) between 1 and 100),
  code text not null check (code ~ '^[A-Z0-9]{1,10}$'),
  device_id text,
  last_seen_at timestamptz,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  unique (store_id, code),
  unique (id, store_id)
);
create index registers_org_id_idx on public.registers (org_id);

-- ---------------------------------------------------------------------------
-- updated_at triggers
-- ---------------------------------------------------------------------------
create trigger set_updated_at before update on public.profiles
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.organizations
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.org_members
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.stores
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.registers
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- An org must always keep at least one active owner.
-- ---------------------------------------------------------------------------
create function private.ensure_org_has_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role = 'owner' and old.status = 'active'
     and (tg_op = 'DELETE' or new.role <> 'owner' or new.status <> 'active')
     and not exists (
       select 1 from public.org_members m
       where m.org_id = old.org_id and m.id <> old.id
         and m.role = 'owner' and m.status = 'active'
     ) then
    raise exception 'An organization must keep at least one active owner'
      using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end;
$$;

create trigger ensure_org_has_owner
  before update or delete on public.org_members
  for each row execute function private.ensure_org_has_owner();

-- ---------------------------------------------------------------------------
-- RLS helper functions
-- security definer so they can read membership tables without recursing into
-- those tables' own policies. All use an empty search_path.
-- ---------------------------------------------------------------------------
create function private.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.platform_admins pa where pa.user_id = (select auth.uid())
  );
$$;

create function private.is_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.org_members m
    where m.org_id = p_org_id
      and m.user_id = (select auth.uid())
      and m.status = 'active'
  );
$$;

-- has_role(org_id, 'owner', 'manager') → true if the user holds any listed role.
create function private.has_role(p_org_id uuid, variadic p_roles public.org_role[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.org_members m
    where m.org_id = p_org_id
      and m.user_id = (select auth.uid())
      and m.status = 'active'
      and m.role = any (p_roles)
  );
$$;

-- Orgs the current user is an active member of, optionally filtered by role.
-- Policies use `org_id in (select private.user_org_ids())` so the set is computed
-- once per statement instead of once per row.
create function private.user_org_ids(p_roles public.org_role[] default null)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.org_id
  from public.org_members m
  where m.user_id = (select auth.uid())
    and m.status = 'active'
    and (p_roles is null or m.role = any (p_roles));
$$;

-- Branches the current user may access: every store of orgs they own, plus stores
-- assigned through member_stores. Optionally filtered by the user's role.
create function private.user_store_ids(p_roles public.org_role[] default null)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id
  from public.org_members m
  join public.stores s on s.org_id = m.org_id
  where m.user_id = (select auth.uid())
    and m.status = 'active'
    and (p_roles is null or m.role = any (p_roles))
    and (
      m.role = 'owner'
      or exists (
        select 1 from public.member_stores ms
        where ms.member_id = m.id and ms.store_id = s.id
      )
    );
$$;

create function private.has_store_access(p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_store_id in (select private.user_store_ids());
$$;

-- True if the current user shares at least one org with p_user_id.
create function private.shares_org_with(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.org_members me
    join public.org_members other on other.org_id = me.org_id
    where me.user_id = (select auth.uid())
      and me.status = 'active'
      and other.user_id = p_user_id
  );
$$;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
