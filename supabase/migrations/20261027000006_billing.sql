-- 0006 Billing: platform plans and one current subscription per org.
-- Payment provider (Paymob) integration arrives in Phase 7.

create table public.plans (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z0-9_]{2,32}$'),
  name_ar text not null,
  name_en text not null,
  price_monthly bigint not null check (price_monthly >= 0), -- piasters
  trial_days integer not null default 14 check (trial_days between 0 and 90),
  limits jsonb not null default '{}'::jsonb, -- max_stores, max_registers, max_products, max_users
  is_default boolean not null default false,  -- plan assigned on signup
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index plans_single_default on public.plans (is_default) where is_default;

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null unique references public.organizations (id),
  plan_id uuid not null references public.plans (id),
  status public.subscription_status not null,
  trial_ends_at timestamptz,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at timestamptz,
  canceled_at timestamptz,
  provider text,
  provider_customer_ref text,
  provider_subscription_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'trialing' or trial_ends_at is not null)
);
create index subscriptions_plan_id_idx on public.subscriptions (plan_id);
create index subscriptions_status_idx on public.subscriptions (status);

create trigger set_updated_at before update on public.plans
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.subscriptions
  for each row execute function private.set_updated_at();

-- Platform data needed in every environment (not just seed). Prices are placeholders.
insert into public.plans (code, name_ar, name_en, price_monthly, trial_days, limits, is_default, sort_order)
values
  ('starter', 'الأساسية', 'Starter', 30000, 14,
   '{"max_stores": 1, "max_registers": 2, "max_products": 1000, "max_users": 3}', true, 1),
  ('pro', 'الاحترافية', 'Pro', 60000, 14,
   '{"max_stores": 5, "max_registers": 10, "max_products": 10000, "max_users": 20}', false, 2);
