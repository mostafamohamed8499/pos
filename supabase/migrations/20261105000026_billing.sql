-- 0026 Phase 7: subscription billing (manual transfers now, providers behind one interface) and the
-- super admin panel.
--
--  * plans: yearly price, feature flags, Business plan; store limit trigger.
--  * platform_settings: payment instructions, VAT rate, grace, seller block for invoices.
--  * subscriptions: interval, comp, discount, admin restriction, scheduled downgrade. Written only by RPCs.
--  * Effective status from dates (private.subscription_state): trialing → active → past_due (grace) →
--    restricted → canceled. Every check uses it; billing_tick only persists it and queues emails.
--  * billing_payments (receipt + reference, approved by a super admin or a provider webhook),
--    billing_invoices (numbered, frozen), provider events (idempotent), notices (each email once).
--  * Restricted orgs can't grow (staff, invitations, pairing, registers, stores); sales, returns and shifts
--    a till rang up keep syncing and are flagged billing_restricted (never drop a sale).
--  * Super admins need MFA (aal2) for every read and write.

-- ===========================================================================
-- Super admin = platform admin with an MFA session
-- ===========================================================================
create or replace function private.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2'
     and exists (select 1 from public.platform_admins pa where pa.user_id = (select auth.uid()));
$$;

-- Platform admin, MFA or not: the app uses it to send an admin without MFA to /admin/mfa.
create function public.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.platform_admins pa where pa.user_id = (select auth.uid()));
$$;

create function private.require_super_admin()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_super_admin() then
    raise exception 'Not allowed' using errcode = '42501', hint = 'mfa_required';
  end if;
end;
$$;

-- Every super admin action is a platform.* row in the org's audit log (or a platform row, org null).
create function private.platform_audit(p_org_id uuid, p_action text, p_entity text, p_entity_id uuid,
                                       p_old jsonb, p_new jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
  values (p_org_id, auth.uid(), p_action, p_entity, p_entity_id, p_old, p_new);
$$;

-- ===========================================================================
-- Plans
-- ===========================================================================
alter table public.plans
  add column price_yearly bigint not null default 0 check (price_yearly >= 0),
  add column features jsonb not null default '{}'::jsonb check (jsonb_typeof(features) = 'object');
alter table public.plans add constraint plans_limits_object check (jsonb_typeof(limits) = 'object');

update public.plans
set price_yearly = price_monthly * 10,
    features = '{"reports_export": true, "loss_prevention": true}',
    limits = case code
      when 'starter' then '{"max_stores": 1, "max_registers": 2, "max_users": 3, "max_products": 1000}'
      else '{"max_stores": 3, "max_registers": 6, "max_users": 15, "max_products": 10000}' end::jsonb;

insert into public.plans (code, name_ar, name_en, price_monthly, price_yearly, trial_days, limits, features, sort_order)
values ('business', 'الأعمال', 'Business', 120000, 1200000, 14,
        '{"max_stores": 20, "max_registers": 50, "max_users": 100, "max_products": 50000}',
        '{"reports_export": true, "loss_prevention": true}', 3)
on conflict (code) do nothing;

-- Writes go through admin_save_plan (audited); no direct writes, even for super admins.
drop policy plans_insert on public.plans;
drop policy plans_update on public.plans;
drop policy subscriptions_insert on public.subscriptions;
drop policy subscriptions_update on public.subscriptions;

create function private.plan_feature(p_org_id uuid, p_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  -- No subscription (platform/test data) = everything on.
  select coalesce((select (p.features ->> p_key)::boolean
                   from public.subscriptions s join public.plans p on p.id = s.plan_id
                   where s.org_id = p_org_id), true);
$$;

create function private.stores_in_use(p_org_id uuid, p_exclude uuid default null)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select (select count(*) from public.stores s
          where s.org_id = p_org_id and s.is_active and s.id is distinct from p_exclude)::integer;
$$;

create function private.enforce_store_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max integer;
begin
  if new.is_active and (tg_op = 'INSERT' or not old.is_active) then
    v_max := private.plan_limit(new.org_id, 'max_stores');
    if v_max is not null then
      perform private.lock_plan(new.org_id);
      if private.stores_in_use(new.org_id, new.id) >= v_max then
        raise exception 'Plan limit reached' using errcode = 'P0001', hint = 'plan_limit_stores', detail = v_max::text;
      end if;
    end if;
  end if;
  return null;
end;
$$;
create trigger enforce_store_limit after insert or update of is_active on public.stores
  for each row execute function private.enforce_store_limit();

-- ===========================================================================
-- Platform settings (one row)
-- ===========================================================================
create table public.platform_settings (
  id boolean primary key default true check (id),
  -- {"instapay": "...", "wallet": "...", "bank": {"name","account","iban","holder"}, "note_ar": "...", "note_en": "..."}
  payment_instructions jsonb not null default '{}'::jsonb check (jsonb_typeof(payment_instructions) = 'object'),
  vat_rate_bp integer not null default 1400 check (vat_rate_bp between 0 and 10000),
  grace_days integer not null default 7 check (grace_days between 0 and 60),
  cancel_after_days integer not null default 60 check (cancel_after_days between 1 and 3650),
  -- {"name_ar","name_en","address","tax_id"} printed on invoices.
  seller jsonb not null default '{}'::jsonb check (jsonb_typeof(seller) = 'object'),
  -- Providers that may take payments here. "mock" is turned on only in test databases (SQL).
  providers text[] not null default '{manual}',
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id)
);
insert into public.platform_settings (id, payment_instructions, seller) values (true,
  '{"instapay": "", "wallet": "", "bank": {"name": "", "account": "", "iban": "", "holder": ""}, "note_ar": "", "note_en": ""}',
  '{"name_ar": "", "name_en": "", "address": "", "tax_id": ""}');

alter table public.platform_settings enable row level security;
alter table public.platform_settings force row level security;
create policy platform_settings_select on public.platform_settings for select to authenticated using (true);
revoke all on public.platform_settings from anon;

-- Changes are audited by admin_save_platform_settings (platform.settings_save).

-- ===========================================================================
-- Subscriptions
-- ===========================================================================
alter table public.subscriptions
  add column billing_interval public.billing_interval not null default 'month',
  add column admin_restricted_at timestamptz,
  add column admin_restricted_reason text check (char_length(admin_restricted_reason) <= 500),
  add column pending_plan_id uuid references public.plans (id),
  add column pending_interval public.billing_interval,
  add column comp_until timestamptz,
  add column comp_note text check (char_length(comp_note) <= 500),
  add column discount_bp integer not null default 0 check (discount_bp between 0 and 10000),
  add column discount_until timestamptz,
  add constraint subscriptions_pending_pair check ((pending_plan_id is null) = (pending_interval is null));

-- The effective state of an org's subscription at p_now. Null = no subscription row (no limits).
--   paid_through = current_period_end once paid, else trial_ends_at; through = greatest(paid_through, comp_until)
--   now < through → trialing (never paid, no comp) or active; < through + grace → past_due;
--   later → restricted, and canceled after cancel_after_days. An admin restriction applies at once.
create function private.subscription_state(p_org_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  s public.subscriptions%rowtype;
  p public.plans%rowtype;
  v_set public.platform_settings%rowtype;
  v_in_trial boolean;
  v_paid timestamptz;
  v_through timestamptz;
  v_restrict timestamptz;
  v_cancel timestamptz;
  v_status text;
  v_comp boolean;
begin
  select * into s from public.subscriptions where org_id = p_org_id;
  if not found then
    return null;
  end if;
  select * into p from public.plans where id = s.plan_id;
  select * into v_set from public.platform_settings where id;

  v_in_trial := s.current_period_end is null;
  v_paid := coalesce(s.current_period_end, s.trial_ends_at, s.created_at);
  v_through := greatest(v_paid, coalesce(s.comp_until, v_paid));
  v_comp := s.comp_until is not null and s.comp_until > p_now and s.comp_until > v_paid;
  if s.admin_restricted_at is not null then
    v_restrict := s.admin_restricted_at;
  else
    v_restrict := v_through + make_interval(days => v_set.grace_days);
  end if;
  v_cancel := v_restrict + make_interval(days => v_set.cancel_after_days);

  v_status := case
    when p_now >= v_cancel then 'canceled'
    when p_now >= v_restrict then 'restricted'
    when p_now >= v_through then 'past_due'
    when v_in_trial and not v_comp then 'trialing'
    else 'active' end;

  return jsonb_build_object(
    'status', v_status,
    'in_trial', v_in_trial,
    'comp', v_comp,
    'paid_through', v_paid,
    'through', v_through,
    'grace_ends_at', case when s.admin_restricted_at is null then v_restrict end,
    'restrict_at', v_restrict,
    'cancel_at', v_cancel,
    'admin_restricted', s.admin_restricted_at is not null,
    'admin_restricted_reason', s.admin_restricted_reason,
    'trial_ends_at', s.trial_ends_at,
    'period_start', s.current_period_start,
    'period_end', s.current_period_end,
    'plan_id', p.id, 'plan_code', p.code, 'plan_name_ar', p.name_ar, 'plan_name_en', p.name_en,
    'interval', s.billing_interval,
    'limits', p.limits, 'features', p.features,
    'pending_plan_id', s.pending_plan_id, 'pending_interval', s.pending_interval,
    'pending_plan_code', (select pp.code from public.plans pp where pp.id = s.pending_plan_id),
    'discount_bp', case when s.discount_bp > 0 and (s.discount_until is null or p_now < s.discount_until)
                        then s.discount_bp else 0 end,
    'discount_until', s.discount_until,
    'comp_until', s.comp_until,
    'grace_days', v_set.grace_days,
    'server_now', p_now);
end;
$$;

create function private.org_restricted(p_org_id uuid, p_at timestamptz default now())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(private.subscription_state(p_org_id, p_at) ->> 'status' in ('restricted', 'canceled'), false);
$$;

-- What every member of the org may know (banners, the till): no prices, no payment details.
create function public.billing_status(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v jsonb;
begin
  if not private.is_org_member(p_org_id) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  v := private.subscription_state(p_org_id);
  if v is null then
    return null;
  end if;
  return jsonb_build_object(
    'status', v -> 'status', 'in_trial', v -> 'in_trial', 'through', v -> 'through',
    'trial_ends_at', v -> 'trial_ends_at', 'grace_ends_at', v -> 'grace_ends_at', 'restrict_at', v -> 'restrict_at',
    'admin_restricted', v -> 'admin_restricted', 'plan_code', v -> 'plan_code', 'features', v -> 'features',
    'server_now', v -> 'server_now');
end;
$$;

-- ===========================================================================
-- Shared math (= src/lib/billing.ts; vectors in 19_billing.test.sql and tests/unit/billing.test.ts)
-- ===========================================================================
-- round_half_up(a × b / c) for non-negative integers, exact (numeric).
create function private.mul_div_half_up(p_a bigint, p_b bigint, p_c bigint)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case when p_c <= 0 then 0 else floor((p_a::numeric * p_b + p_c::numeric / 2) / p_c)::bigint end;
$$;

-- Same-interval upgrade: the price difference for the days left of the period.
create function private.prorate_upgrade(p_old bigint, p_new bigint, p_days_left integer, p_days_total integer)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select private.mul_div_half_up(greatest(p_new - p_old, 0), least(greatest(p_days_left, 0), p_days_total), p_days_total);
$$;

-- Unused part of the current period, credited when the interval changes (a new period starts).
create function private.prorate_credit(p_old bigint, p_days_left integer, p_days_total integer)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select private.mul_div_half_up(p_old, least(greatest(p_days_left, 0), p_days_total), p_days_total);
$$;

-- {charge, discount, subtotal, vat, total}: discount on the charge, then VAT on what is left.
create function private.billing_amounts(p_charge bigint, p_discount_bp integer, p_vat_bp integer)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  with d as (select private.mul_div_half_up(greatest(p_charge, 0), p_discount_bp, 10000) as discount)
  select jsonb_build_object(
    'charge', greatest(p_charge, 0),
    'discount', d.discount,
    'subtotal', greatest(p_charge, 0) - d.discount,
    'vat', private.mul_div_half_up(greatest(p_charge, 0) - d.discount, p_vat_bp, 10000),
    'total', greatest(p_charge, 0) - d.discount + private.mul_div_half_up(greatest(p_charge, 0) - d.discount, p_vat_bp, 10000))
  from d;
$$;

create function private.plan_price(p_plan public.plans, p_interval public.billing_interval)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case p_interval when 'year' then p_plan.price_yearly else p_plan.price_monthly end;
$$;

create function private.period_end(p_start timestamptz, p_interval public.billing_interval)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select p_start + case p_interval when 'year' then interval '1 year' else interval '1 month' end;
$$;

-- A scheduled change must cost less: a cheaper plan on the current interval, or monthly instead of
-- yearly at no higher monthly price.
create function private.is_downgrade(p_cur public.plans, p_cur_interval public.billing_interval,
                                     p_tgt public.plans, p_tgt_interval public.billing_interval)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_tgt_interval = p_cur_interval then private.plan_price(p_tgt, p_cur_interval) < private.plan_price(p_cur, p_cur_interval)
    when p_tgt_interval = 'month' then p_tgt.price_monthly <= p_cur.price_monthly
    else false end;
$$;

-- Active usage against a plan's limits: the keys over the limit, {} when everything fits.
create function private.over_limits(p_org_id uuid, p_limits jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(k, jsonb_build_object('used', used, 'max', max)), '{}'::jsonb)
  from (values
    ('max_stores', private.stores_in_use(p_org_id), (p_limits ->> 'max_stores')::integer),
    ('max_registers', private.registers_in_use(p_org_id), (p_limits ->> 'max_registers')::integer),
    ('max_users', private.staff_in_use(p_org_id), (p_limits ->> 'max_users')::integer)
  ) v(k, used, max)
  where max is not null and used > max;
$$;

-- A quote for paying p_plan/p_interval now. Raises (hint) when the change must be a scheduled downgrade.
--   kind upgrade (same interval, paid period running): difference for the days left, period unchanged.
--   kind upgrade (month → year, or same plan): credit for the days left, new period from approval.
--   kind renewal / new: full price; the period continues from paid_through while not restricted (a late
--   payer gains no days), else starts at approval. A scheduled downgrade is what a renewal buys.
create function private.billing_quote(p_org_id uuid, p_plan_id uuid, p_interval public.billing_interval,
                                      p_now timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  st jsonb := private.subscription_state(p_org_id, p_now);
  s public.subscriptions%rowtype;
  cur public.plans%rowtype;
  tgt public.plans%rowtype;
  v_vat integer := (select vat_rate_bp from public.platform_settings where id);
  v_kind text;
  v_charge bigint;
  v_credit bigint := 0;
  v_days_left integer := 0;
  v_days_total integer := 0;
  v_start timestamptz;
  v_end timestamptz;
  v_mode text;
  v_paid timestamptz;
  v_status text;
  v_cur_price bigint;
  v_tgt_price bigint;
begin
  if st is null then
    raise exception 'No subscription' using errcode = 'P0001', hint = 'no_subscription';
  end if;
  select * into s from public.subscriptions where org_id = p_org_id;
  select * into cur from public.plans where id = s.plan_id;
  select * into tgt from public.plans where id = p_plan_id and is_active;
  if not found then
    raise exception 'Unknown plan' using errcode = 'P0001', hint = 'plan_unavailable';
  end if;
  v_status := st ->> 'status';
  v_paid := (st ->> 'paid_through')::timestamptz;
  v_cur_price := private.plan_price(cur, s.billing_interval);
  v_tgt_price := private.plan_price(tgt, p_interval);

  if not (st ->> 'in_trial')::boolean and v_status = 'active' and v_paid > p_now
     and (tgt.id <> cur.id or p_interval <> s.billing_interval) then
    -- A change during a paid period.
    if p_interval = 'month' and s.billing_interval = 'year'
       or private.plan_price(tgt, s.billing_interval) < v_cur_price
       or (p_interval = s.billing_interval and v_tgt_price <= v_cur_price) then
      raise exception 'Use a scheduled change' using errcode = 'P0001', hint = 'use_downgrade';
    end if;
    v_days_left := ceil(extract(epoch from (v_paid - p_now)) / 86400)::integer;
    v_days_total := round(extract(epoch from (v_paid - s.current_period_start)) / 86400)::integer;
    v_kind := 'upgrade';
    if p_interval = s.billing_interval then
      v_charge := private.prorate_upgrade(v_cur_price, v_tgt_price, v_days_left, v_days_total);
      v_mode := 'keep';
      v_start := s.current_period_start;
      v_end := s.current_period_end;
    else
      v_credit := private.prorate_credit(v_cur_price, v_days_left, v_days_total);
      v_charge := greatest(v_tgt_price - v_credit, 0);
      v_mode := 'now';
      v_start := p_now;
      v_end := private.period_end(p_now, p_interval);
    end if;
  else
    -- New period: a renewal of what's due (the scheduled change if any), or a first payment.
    if s.pending_plan_id is not null and p_plan_id = s.pending_plan_id and p_interval = s.pending_interval then
      null; -- paying the scheduled change: allowed
    elsif v_status = 'active' and not (st ->> 'in_trial')::boolean
          and (private.plan_price(tgt, s.billing_interval) < v_cur_price
               or (p_interval = 'month' and s.billing_interval = 'year')) then
      raise exception 'Use a scheduled change' using errcode = 'P0001', hint = 'use_downgrade';
    end if;
    v_kind := case when (st ->> 'in_trial')::boolean then 'new' else 'renewal' end;
    -- One period paid ahead at most: a stack of prepaid periods would make a later upgrade (priced
    -- over the current period only) far too cheap.
    if s.current_period_start is not null and s.current_period_start > p_now then
      raise exception 'Already paid ahead' using errcode = 'P0001', hint = 'already_prepaid';
    end if;
    v_charge := v_tgt_price;
    if v_status in ('restricted', 'canceled') or v_paid < p_now and v_status <> 'past_due' then
      v_mode := 'now';
      v_start := p_now;
    else
      v_mode := 'continue';
      v_start := v_paid;
    end if;
    v_end := private.period_end(v_start, p_interval);
    -- A cheaper plan than the current one only fits if usage fits.
    if private.over_limits(p_org_id, tgt.limits) <> '{}'::jsonb then
      raise exception 'Over the plan limits' using errcode = 'P0001', hint = 'downgrade_over_limits',
        detail = private.over_limits(p_org_id, tgt.limits)::text;
    end if;
  end if;

  return private.billing_amounts(v_charge, (st ->> 'discount_bp')::integer, v_vat) || jsonb_build_object(
    'kind', v_kind,
    'plan_id', tgt.id, 'plan_code', tgt.code, 'plan_name_ar', tgt.name_ar, 'plan_name_en', tgt.name_en,
    'interval', p_interval,
    'from_plan_code', cur.code, 'from_interval', s.billing_interval,
    'price', v_tgt_price, 'credit', v_credit,
    'days_left', v_days_left, 'days_total', v_days_total,
    'start_mode', v_mode, 'period_start', v_start, 'period_end', v_end,
    'discount_bp', (st ->> 'discount_bp')::integer, 'vat_bp', v_vat,
    'quoted_at', p_now);
end;
$$;

-- ===========================================================================
-- Payments and invoices
-- ===========================================================================
create table public.billing_payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  client_uuid uuid not null unique,
  plan_id uuid not null references public.plans (id),
  billing_interval public.billing_interval not null,
  kind text not null check (kind in ('new', 'renewal', 'upgrade')),
  quote jsonb not null,
  subtotal bigint not null check (subtotal >= 0),
  vat_amount bigint not null check (vat_amount >= 0),
  total bigint not null check (total >= 0),
  quote_expires_at timestamptz not null,
  provider text not null check (provider ~ '^[a-z0-9_]{2,32}$'),
  provider_ref text check (char_length(provider_ref) <= 200),
  method text check (method in ('instapay', 'wallet', 'bank')),
  reference text check (char_length(btrim(reference)) between 4 and 100),
  reference_norm text generated always as (upper(regexp_replace(reference, '[^0-9A-Za-z]', '', 'g'))) stored,
  receipt_path text check (char_length(receipt_path) <= 300),
  receipt_sha256 text check (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'awaiting_receipt'
    check (status in ('awaiting_receipt', 'pending', 'approved', 'rejected', 'canceled', 'refunded')),
  reject_reason text check (char_length(reject_reason) <= 500),
  created_by uuid not null default auth.uid() references auth.users (id),
  submitted_at timestamptz,
  decided_by uuid references auth.users (id),
  decided_at timestamptz,
  decided_via text check (decided_via ~ '^[a-z0-9_]{2,32}$'),
  refunded_amount bigint check (refunded_amount > 0),
  refunded_at timestamptz,
  refund_note text check (char_length(refund_note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id)
);
create index billing_payments_org_idx on public.billing_payments (org_id, created_at desc);
create index billing_payments_status_idx on public.billing_payments (status, submitted_at);
create index billing_payments_plan_idx on public.billing_payments (plan_id);
-- One open payment per org.
create unique index billing_payments_one_open on public.billing_payments (org_id)
  where status in ('awaiting_receipt', 'pending');
-- A transfer reference or a receipt file counts once, across every org (rejected/canceled ones free it).
create unique index billing_payments_reference_once on public.billing_payments (method, reference_norm)
  where status not in ('rejected', 'canceled') and reference_norm is not null;
create unique index billing_payments_receipt_once on public.billing_payments (receipt_sha256)
  where status not in ('rejected', 'canceled') and receipt_sha256 is not null;

create trigger set_updated_at before update on public.billing_payments
  for each row execute function private.set_updated_at();
create trigger prevent_delete before delete on public.billing_payments
  for each row execute function private.prevent_delete();
create trigger protect_identity_columns before update on public.billing_payments
  for each row execute function private.protect_identity_columns();
create trigger audit_row_change after update on public.billing_payments
  for each row execute function private.audit_row_change();

create table private.invoice_counters (
  year integer primary key,
  last_seq integer not null default 0
);
revoke all on private.invoice_counters from public, anon, authenticated;

create table public.billing_invoices (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  payment_id uuid not null unique,
  number text not null unique check (number ~ '^INV-[0-9]{4}-[0-9]{6}$'),
  issued_at timestamptz not null default now(),
  -- Frozen at approval: seller, buyer, plan, period, lines, VAT. Later edits change nothing here.
  snapshot jsonb not null,
  subtotal bigint not null check (subtotal >= 0),
  vat_amount bigint not null check (vat_amount >= 0),
  total bigint not null check (total >= 0),
  foreign key (payment_id, org_id) references public.billing_payments (id, org_id)
);
create index billing_invoices_org_idx on public.billing_invoices (org_id, issued_at desc);
create trigger prevent_update before update on public.billing_invoices
  for each row execute function private.prevent_update();
create trigger prevent_delete before delete on public.billing_invoices
  for each row execute function private.prevent_delete();

alter table public.billing_payments enable row level security;
alter table public.billing_payments force row level security;
alter table public.billing_invoices enable row level security;
alter table public.billing_invoices force row level security;
-- Owners only (prices, receipts); no insert/update/delete policy for anyone: RPCs only.
create policy billing_payments_select on public.billing_payments for select to authenticated
  using (org_id in (select private.user_org_ids('{owner}')) or (select private.is_super_admin()));
create policy billing_invoices_select on public.billing_invoices for select to authenticated
  using (org_id in (select private.user_org_ids('{owner}')) or (select private.is_super_admin()));
revoke all on public.billing_payments, public.billing_invoices from anon;

-- Provider webhooks, each event once.
create table private.billing_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_id text not null,
  payment_id uuid,
  type text not null,
  amount bigint,
  result text,
  received_at timestamptz not null default now(),
  unique (provider, event_id)
);
-- Each billing email once per subject (kind + period).
create table private.billing_notices (
  org_id uuid not null references public.organizations (id),
  kind text not null,
  period_key text not null,
  created_at timestamptz not null default now(),
  primary key (org_id, kind, period_key)
);
revoke all on private.billing_events, private.billing_notices from public, anon, authenticated;

-- ===========================================================================
-- Emails
-- ===========================================================================
alter table private.email_outbox drop constraint email_outbox_kind_check;
alter table private.email_outbox add constraint email_outbox_kind_check check (kind in (
  'owner_demoted', 'owner_deactivated', 'owner_added',
  'trial_ending', 'payment_received', 'payment_pending_admin', 'payment_approved', 'payment_rejected',
  'renewal_due', 'grace_ending', 'restricted'));

-- To the org's active owners who sign in by email; payment_pending_admin goes to the platform admins.
-- p_period_key dedups (null = always send).
create function private.queue_billing_email(p_org_id uuid, p_kind text, p_data jsonb, p_period_key text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_period_key is not null then
    insert into private.billing_notices (org_id, kind, period_key) values (p_org_id, p_kind, p_period_key)
    on conflict do nothing;
    if not found then
      return;
    end if;
  end if;
  if p_kind = 'payment_pending_admin' then
    insert into private.email_outbox (org_id, to_user_id, kind, data)
    select p_org_id, pa.user_id, p_kind, p_data from public.platform_admins pa;
  else
    insert into private.email_outbox (org_id, to_user_id, kind, data)
    select p_org_id, m.user_id, p_kind, p_data
    from public.org_members m
    where m.org_id = p_org_id and m.role = 'owner' and m.status = 'active' and m.kind = 'person'
      and m.login = 'email';
  end if;
end;
$$;

-- ===========================================================================
-- Receipts: private bucket, path {org_id}/{payment_id}/{name}. Owners upload for their open payment;
-- owners and super admins read.
-- ===========================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('billing-receipts', 'billing-receipts', false, 5242880,
        array['image/webp', 'image/jpeg', 'image/png', 'application/pdf'])
on conflict (id) do nothing;

create function private.can_upload_billing_receipt(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.billing_payments b
    where (storage.foldername(p_name))[1] = b.org_id::text
      and (storage.foldername(p_name))[2] = b.id::text
      and array_length(storage.foldername(p_name), 1) = 2
      and b.status = 'awaiting_receipt'
      and b.org_id in (select private.user_org_ids('{owner}')));
$$;

create policy billing_receipts_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'billing-receipts' and private.can_upload_billing_receipt(name));
create policy billing_receipts_select on storage.objects for select to authenticated
  using (bucket_id = 'billing-receipts'
         and ((storage.foldername(name))[1] in (select o::text from private.user_org_ids('{owner}') o)
              or (select private.is_super_admin())));

-- ===========================================================================
-- Owner RPCs
-- ===========================================================================
create function private.require_owner(p_org_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.has_role(p_org_id, 'owner') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
end;
$$;

create function public.billing_overview(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_set public.platform_settings%rowtype;
begin
  perform private.require_owner(p_org_id);
  select * into v_set from public.platform_settings where id;
  return jsonb_build_object(
    'state', private.subscription_state(p_org_id),
    'usage', jsonb_build_object('max_stores', private.stores_in_use(p_org_id),
                                'max_registers', private.registers_in_use(p_org_id),
                                'max_users', private.staff_in_use(p_org_id)),
    'plans', (select coalesce(jsonb_agg(jsonb_build_object(
                'id', p.id, 'code', p.code, 'name_ar', p.name_ar, 'name_en', p.name_en,
                'price_monthly', p.price_monthly, 'price_yearly', p.price_yearly,
                'limits', p.limits, 'features', p.features) order by p.sort_order, p.price_monthly), '[]')
              from public.plans p where p.is_active),
    'open_payment', (select to_jsonb(b) - 'receipt_sha256' from public.billing_payments b
                     where b.org_id = p_org_id and b.status in ('awaiting_receipt', 'pending')),
    'instructions', v_set.payment_instructions,
    'vat_rate_bp', v_set.vat_rate_bp,
    'providers', to_jsonb(v_set.providers));
end;
$$;

create function public.quote_plan_change(p_org_id uuid, p_plan_code text, p_interval public.billing_interval)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_owner(p_org_id);
  return private.billing_quote(p_org_id, (select id from public.plans where code = p_plan_code), p_interval);
end;
$$;

-- Starts a payment at the quoted amount (valid 7 days). Idempotent on p_client_uuid.
create function public.start_payment(p_org_id uuid, p_plan_code text, p_interval public.billing_interval,
                                     p_client_uuid uuid, p_provider text default 'manual')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_quote jsonb;
  v_row public.billing_payments%rowtype;
begin
  perform private.require_owner(p_org_id);
  select * into v_row from public.billing_payments where client_uuid = p_client_uuid;
  if found then
    if v_row.org_id <> p_org_id then
      raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
    end if;
    return to_jsonb(v_row) - 'receipt_sha256' || jsonb_build_object('replayed', true);
  end if;
  if not exists (select 1 from public.platform_settings where id and p_provider = any (providers)) then
    raise exception 'Provider not available' using errcode = 'P0001', hint = 'provider_unavailable';
  end if;
  perform 1 from public.subscriptions where org_id = p_org_id for update;
  if exists (select 1 from public.billing_payments
             where org_id = p_org_id and status in ('awaiting_receipt', 'pending')) then
    raise exception 'A payment is open' using errcode = 'P0001', hint = 'payment_open';
  end if;
  v_quote := private.billing_quote(p_org_id, (select id from public.plans where code = p_plan_code), p_interval);
  if (v_quote ->> 'charge')::bigint <= 0 then
    raise exception 'Nothing to pay' using errcode = 'P0001', hint = 'nothing_to_pay';
  end if;
  insert into public.billing_payments (org_id, client_uuid, plan_id, billing_interval, kind, quote,
                                       subtotal, vat_amount, total, quote_expires_at, provider)
  values (p_org_id, p_client_uuid, (v_quote ->> 'plan_id')::uuid, p_interval, v_quote ->> 'kind', v_quote,
          (v_quote ->> 'subtotal')::bigint, (v_quote ->> 'vat')::bigint, (v_quote ->> 'total')::bigint,
          now() + interval '7 days', p_provider)
  returning * into v_row;
  -- Fully discounted: nothing to transfer, so it is approved (and invoiced at 0) right away.
  if v_row.total = 0 then
    update public.billing_payments set status = 'pending', submitted_at = now() where id = v_row.id;
    perform private.approve_payment(v_row.id, 'discount');
    select * into v_row from public.billing_payments where id = v_row.id;
  end if;
  return to_jsonb(v_row) - 'receipt_sha256';
end;
$$;

-- The owner's receipt for a manual payment (service role only: the server read the stored file with
-- the owner's session and computed p_sha256 itself, so a caller can't pass off a reused file with a
-- made-up hash). The file must be in the payment's folder. Same reference or file twice → refused.
create function public.submit_payment_receipt(p_user_id uuid, p_payment_id uuid, p_method text, p_reference text,
                                              p_receipt_path text, p_sha256 text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
  v_norm text := upper(regexp_replace(coalesce(p_reference, ''), '[^0-9A-Za-z]', '', 'g'));
begin
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found or not exists (select 1 from public.org_members m
                              where m.org_id = v.org_id and m.user_id = p_user_id and m.role = 'owner'
                                and m.status = 'active' and m.kind = 'person') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v.status <> 'awaiting_receipt' or v.provider <> 'manual' then
    raise exception 'Not awaiting a receipt' using errcode = 'P0001', hint = 'not_awaiting_receipt';
  end if;
  if now() > v.quote_expires_at then
    raise exception 'Quote expired' using errcode = 'P0001', hint = 'quote_expired';
  end if;
  if p_method not in ('instapay', 'wallet', 'bank') or char_length(v_norm) < 4 then
    raise exception 'Bad reference' using errcode = 'P0001', hint = 'bad_reference';
  end if;
  if (storage.foldername(p_receipt_path))[1] is distinct from v.org_id::text
     or (storage.foldername(p_receipt_path))[2] is distinct from v.id::text
     or not exists (select 1 from storage.objects o where o.bucket_id = 'billing-receipts' and o.name = p_receipt_path) then
    raise exception 'Receipt missing' using errcode = 'P0001', hint = 'receipt_missing';
  end if;
  if exists (select 1 from public.billing_payments b
             where b.method = p_method and b.reference_norm = v_norm and b.id <> v.id
               and b.status not in ('rejected', 'canceled')) then
    raise exception 'Reference used' using errcode = 'P0001', hint = 'duplicate_reference';
  end if;
  if exists (select 1 from public.billing_payments b
             where b.receipt_sha256 = p_sha256 and b.id <> v.id and b.status not in ('rejected', 'canceled')) then
    raise exception 'Receipt used' using errcode = 'P0001', hint = 'duplicate_receipt';
  end if;
  begin
    update public.billing_payments
    set method = p_method, reference = btrim(p_reference), receipt_path = p_receipt_path, receipt_sha256 = p_sha256,
        status = 'pending', submitted_at = now()
    where id = v.id;
  exception when unique_violation then
    -- A concurrent submission took the same reference or file.
    raise exception 'Reference used' using errcode = 'P0001', hint = 'duplicate_reference';
  end;
  perform private.queue_billing_email(v.org_id, 'payment_received',
    jsonb_build_object('payment_id', v.id, 'total', v.total, 'plan_code', v.quote ->> 'plan_code'));
  perform private.queue_billing_email(v.org_id, 'payment_pending_admin',
    jsonb_build_object('payment_id', v.id, 'total', v.total, 'plan_code', v.quote ->> 'plan_code'));
  return jsonb_build_object('ok', true);
end;
$$;

create function public.cancel_payment(p_payment_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
begin
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found or not private.has_role(v.org_id, 'owner') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if v.status not in ('awaiting_receipt', 'pending') then
    raise exception 'Not open' using errcode = 'P0001', hint = 'not_pending';
  end if;
  -- A gateway charge may still go through: it can be canceled once its quote has expired.
  if v.provider <> 'manual' and now() < v.quote_expires_at then
    raise exception 'Gateway payment in progress' using errcode = 'P0001', hint = 'gateway_in_progress';
  end if;
  update public.billing_payments set status = 'canceled', decided_at = now(), decided_by = auth.uid(),
    decided_via = 'owner' where id = v.id;
end;
$$;

-- A cheaper plan or monthly instead of yearly, from the end of the paid period. Refused while the org's
-- active stores, registers or staff don't fit the new plan (detail lists them).
create function public.schedule_downgrade(p_org_id uuid, p_plan_code text, p_interval public.billing_interval)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  tgt public.plans%rowtype;
  cur public.plans%rowtype;
  s public.subscriptions%rowtype;
  v_over jsonb;
begin
  perform private.require_owner(p_org_id);
  select * into tgt from public.plans where code = p_plan_code and is_active;
  if not found then
    raise exception 'Unknown plan' using errcode = 'P0001', hint = 'plan_unavailable';
  end if;
  select * into s from public.subscriptions where org_id = p_org_id for update;
  select * into cur from public.plans where id = s.plan_id;
  -- Only to something cheaper (or monthly instead of yearly at no higher monthly price), and only
  -- from a paid period: in a trial the owner simply pays for the plan they want.
  if s.current_period_end is null or not private.is_downgrade(cur, s.billing_interval, tgt, p_interval) then
    raise exception 'Not a downgrade' using errcode = 'P0001', hint = 'not_a_downgrade';
  end if;
  v_over := private.over_limits(p_org_id, tgt.limits);
  if v_over <> '{}'::jsonb then
    raise exception 'Over the plan limits' using errcode = 'P0001', hint = 'downgrade_over_limits',
      detail = v_over::text;
  end if;
  update public.subscriptions set pending_plan_id = tgt.id, pending_interval = p_interval where org_id = p_org_id;
  return jsonb_build_object('ok', true, 'applies_at', private.subscription_state(p_org_id) -> 'paid_through');
end;
$$;

create function public.cancel_scheduled_change(p_org_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_owner(p_org_id);
  update public.subscriptions set pending_plan_id = null, pending_interval = null where org_id = p_org_id;
end;
$$;

-- ===========================================================================
-- Approval (super admin or provider): activates / renews / upgrades and issues the invoice.
-- ===========================================================================
create function private.approve_payment(p_payment_id uuid, p_via text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
  s public.subscriptions%rowtype;
  o public.organizations%rowtype;
  v_set public.platform_settings%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_year integer := extract(year from (now() at time zone 'Africa/Cairo'))::integer;
  v_seq integer;
  v_number text;
  v_invoice public.billing_invoices%rowtype;
  v_check jsonb;
begin
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found then
    raise exception 'Unknown payment' using errcode = 'P0001', hint = 'not_found';
  end if;
  -- A manual payment needs its receipt first; a provider payment may be confirmed straight away.
  if not (v.status = 'pending' or v.status = 'awaiting_receipt' and v.provider <> 'manual' and p_via <> 'admin') then
    raise exception 'Not pending' using errcode = 'P0001', hint = 'not_pending';
  end if;
  select * into s from public.subscriptions where org_id = v.org_id for update;
  select * into o from public.organizations where id = v.org_id;
  select * into v_set from public.platform_settings where id;

  -- An admin approving later: the payment must still buy what it was quoted for (same kind and
  -- period mode, plan still offered, usage within its limits). Else reject and ask for a new quote.
  -- A gateway confirms within seconds of its quote and the money is already taken, so it isn't re-checked.
  if p_via = 'admin' then
    begin
      v_check := private.billing_quote(v.org_id, v.plan_id, v.billing_interval);
    exception when sqlstate 'P0001' then
      v_check := null;
    end;
    if v_check is null or v_check ->> 'kind' <> v.kind or v_check ->> 'start_mode' <> v.quote ->> 'start_mode' then
      raise exception 'Quote out of date' using errcode = 'P0001', hint = 'quote_stale';
    end if;
  end if;

  if v.quote ->> 'start_mode' = 'keep' then
    v_start := s.current_period_start;
    v_end := s.current_period_end;
  elsif v.quote ->> 'start_mode' = 'continue' then
    -- Continue from where the paid time ends (never before the quote's start).
    v_start := greatest((v.quote ->> 'period_start')::timestamptz,
                        coalesce(s.current_period_end, s.trial_ends_at, (v.quote ->> 'period_start')::timestamptz));
    -- Lapsed into restriction while waiting for approval: the paid period starts now.
    if private.org_restricted(v.org_id) and s.admin_restricted_at is null then
      v_start := now();
    end if;
    v_end := private.period_end(v_start, v.billing_interval);
  elsif v.kind = 'upgrade' then
    -- Month → year: the credit covered the old period up to the quote, so the new one starts there.
    v_start := (v.quote ->> 'period_start')::timestamptz;
    v_end := private.period_end(v_start, v.billing_interval);
  else
    v_start := now();
    v_end := private.period_end(v_start, v.billing_interval);
  end if;

  update public.subscriptions
  set plan_id = v.plan_id, billing_interval = v.billing_interval, status = 'active',
      current_period_start = v_start, current_period_end = v_end, canceled_at = null,
      pending_plan_id = case when v.plan_id = pending_plan_id and v.billing_interval = pending_interval
                             then null else pending_plan_id end,
      pending_interval = case when v.plan_id = pending_plan_id and v.billing_interval = pending_interval
                              then null else pending_interval end
  where org_id = v.org_id;

  insert into private.invoice_counters (year, last_seq) values (v_year, 1)
  on conflict (year) do update set last_seq = private.invoice_counters.last_seq + 1
  returning last_seq into v_seq;
  v_number := format('INV-%s-%s', v_year, lpad(v_seq::text, 6, '0'));

  insert into public.billing_invoices (org_id, payment_id, number, snapshot, subtotal, vat_amount, total)
  values (v.org_id, v.id, v_number, jsonb_build_object(
      'seller', v_set.seller,
      'buyer', jsonb_build_object('org_id', o.id, 'name', o.name),
      'plan_code', v.quote ->> 'plan_code', 'plan_name_ar', v.quote ->> 'plan_name_ar',
      'plan_name_en', v.quote ->> 'plan_name_en', 'interval', v.billing_interval, 'kind', v.kind,
      'period_start', v_start, 'period_end', v_end,
      'price', (v.quote ->> 'price')::bigint, 'credit', (v.quote ->> 'credit')::bigint,
      'days_left', (v.quote ->> 'days_left')::integer, 'days_total', (v.quote ->> 'days_total')::integer,
      'charge', (v.quote ->> 'charge')::bigint, 'discount', (v.quote ->> 'discount')::bigint,
      'discount_bp', (v.quote ->> 'discount_bp')::integer, 'vat_bp', (v.quote ->> 'vat_bp')::integer,
      'method', v.method, 'reference', v.reference, 'provider', v.provider),
    v.subtotal, v.vat_amount, v.total)
  returning * into v_invoice;

  update public.billing_payments
  set status = 'approved', decided_at = now(), decided_by = auth.uid(), decided_via = p_via
  where id = v.id;

  perform private.queue_billing_email(v.org_id, 'payment_approved', jsonb_build_object(
    'payment_id', v.id, 'invoice_id', v_invoice.id, 'invoice_number', v_number, 'total', v.total,
    'period_end', v_end, 'plan_code', v.quote ->> 'plan_code'));
  return jsonb_build_object('ok', true, 'invoice_id', v_invoice.id, 'invoice_number', v_number,
                            'period_start', v_start, 'period_end', v_end);
end;
$$;

-- ===========================================================================
-- Super admin RPCs (MFA; every call audited)
-- ===========================================================================
create function public.admin_approve_payment(p_payment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_result jsonb;
begin
  perform private.require_super_admin();
  select org_id into v_org from public.billing_payments where id = p_payment_id;
  v_result := private.approve_payment(p_payment_id, 'admin');
  perform private.platform_audit(v_org, 'platform.payment_approve', 'billing_payments', p_payment_id, null, v_result);
  return v_result;
end;
$$;

create function public.admin_reject_payment(p_payment_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
begin
  perform private.require_super_admin();
  if char_length(btrim(coalesce(p_reason, ''))) not between 3 and 500 then
    raise exception 'Reason required' using errcode = 'P0001', hint = 'reason_required';
  end if;
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found or v.status not in ('awaiting_receipt', 'pending') then
    raise exception 'Not pending' using errcode = 'P0001', hint = 'not_pending';
  end if;
  update public.billing_payments set status = 'rejected', reject_reason = btrim(p_reason), decided_at = now(),
    decided_by = auth.uid(), decided_via = 'admin' where id = v.id;
  perform private.queue_billing_email(v.org_id, 'payment_rejected',
    jsonb_build_object('payment_id', v.id, 'reason', btrim(p_reason), 'total', v.total));
  perform private.platform_audit(v.org_id, 'platform.payment_reject', 'billing_payments', v.id, null,
    jsonb_build_object('reason', btrim(p_reason)));
end;
$$;

-- Records a refund the provider (or the admin, for a manual transfer) made. The invoice stays; the
-- subscription is not changed (restrict it separately if that's the intent).
create function public.admin_refund_payment(p_payment_id uuid, p_amount bigint, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
begin
  perform private.require_super_admin();
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found or v.status <> 'approved' then
    raise exception 'Not approved' using errcode = 'P0001', hint = 'not_approved';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > v.total then
    raise exception 'Bad amount' using errcode = 'P0001', hint = 'bad_amount';
  end if;
  update public.billing_payments set status = 'refunded', refunded_amount = p_amount, refunded_at = now(),
    refund_note = nullif(btrim(p_note), '') where id = v.id;
  perform private.platform_audit(v.org_id, 'platform.payment_refund', 'billing_payments', v.id, null,
    jsonb_build_object('amount', p_amount, 'note', p_note));
end;
$$;

create function private.admin_subscription_change(p_org_id uuid, p_action text, p_set jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.subscriptions%rowtype;
  v_new public.subscriptions%rowtype;
begin
  select * into v_old from public.subscriptions where org_id = p_org_id for update;
  if not found then
    raise exception 'No subscription' using errcode = 'P0001', hint = 'no_subscription';
  end if;
  update public.subscriptions s set
    trial_ends_at = case when p_set ? 'trial_ends_at' then (p_set ->> 'trial_ends_at')::timestamptz else s.trial_ends_at end,
    comp_until = case when p_set ? 'comp_until' then (p_set ->> 'comp_until')::timestamptz else s.comp_until end,
    comp_note = case when p_set ? 'comp_note' then p_set ->> 'comp_note' else s.comp_note end,
    discount_bp = case when p_set ? 'discount_bp' then (p_set ->> 'discount_bp')::integer else s.discount_bp end,
    discount_until = case when p_set ? 'discount_until' then (p_set ->> 'discount_until')::timestamptz else s.discount_until end,
    admin_restricted_at = case when p_set ? 'admin_restricted_at' then (p_set ->> 'admin_restricted_at')::timestamptz
                               else s.admin_restricted_at end,
    admin_restricted_reason = case when p_set ? 'admin_restricted_reason' then p_set ->> 'admin_restricted_reason'
                                   else s.admin_restricted_reason end
  where s.org_id = p_org_id
  returning * into v_new;
  update public.subscriptions set status = (private.subscription_state(p_org_id) ->> 'status')::public.subscription_status
  where org_id = p_org_id;
  perform private.platform_audit(p_org_id, p_action, 'subscriptions', v_new.id, to_jsonb(v_old), to_jsonb(v_new));
end;
$$;

create function public.admin_extend_trial(p_org_id uuid, p_days integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.subscriptions%rowtype;
begin
  perform private.require_super_admin();
  if p_days is null or p_days not between 1 and 90 then
    raise exception 'Bad days' using errcode = 'P0001', hint = 'bad_days';
  end if;
  select * into s from public.subscriptions where org_id = p_org_id;
  if found and s.current_period_end is not null then
    raise exception 'Not in trial' using errcode = 'P0001', hint = 'not_in_trial';
  end if;
  perform private.admin_subscription_change(p_org_id, 'platform.trial_extend', jsonb_build_object(
    'trial_ends_at', greatest(coalesce(s.trial_ends_at, now()), now()) + make_interval(days => p_days)));
end;
$$;

create function public.admin_set_comp(p_org_id uuid, p_until timestamptz, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  if p_until is not null and (p_until <= now() or p_until > now() + interval '5 years') then
    raise exception 'Bad date' using errcode = 'P0001', hint = 'bad_date';
  end if;
  perform private.admin_subscription_change(p_org_id, 'platform.comp', jsonb_build_object(
    'comp_until', p_until, 'comp_note', nullif(btrim(coalesce(p_note, '')), '')));
end;
$$;

create function public.admin_set_discount(p_org_id uuid, p_bp integer, p_until timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  if p_bp is null or p_bp not between 0 and 10000 or (p_until is not null and p_until <= now()) then
    raise exception 'Bad discount' using errcode = 'P0001', hint = 'bad_discount';
  end if;
  perform private.admin_subscription_change(p_org_id, 'platform.discount', jsonb_build_object(
    'discount_bp', p_bp, 'discount_until', p_until));
end;
$$;

create function public.admin_restrict(p_org_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  if char_length(btrim(coalesce(p_reason, ''))) not between 3 and 500 then
    raise exception 'Reason required' using errcode = 'P0001', hint = 'reason_required';
  end if;
  perform private.admin_subscription_change(p_org_id, 'platform.restrict', jsonb_build_object(
    'admin_restricted_at', now(), 'admin_restricted_reason', btrim(p_reason)));
end;
$$;

create function public.admin_restore(p_org_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  perform private.admin_subscription_change(p_org_id, 'platform.restore', jsonb_build_object(
    'admin_restricted_at', null, 'admin_restricted_reason', null));
end;
$$;

-- Creates or edits a plan by code. Limits: max_stores/max_registers/max_users/max_products (null = none).
create function public.admin_save_plan(p_plan jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.plans%rowtype;
  v_id uuid;
  v_limits jsonb := coalesce(p_plan -> 'limits', '{}');
  v_features jsonb := coalesce(p_plan -> 'features', '{}');
  k text;
begin
  perform private.require_super_admin();
  for k in select jsonb_object_keys(v_limits) loop
    if k not in ('max_stores', 'max_registers', 'max_users', 'max_products')
       or jsonb_typeof(v_limits -> k) <> 'number' or (v_limits ->> k)::numeric < 0
       or (v_limits ->> k)::numeric <> floor((v_limits ->> k)::numeric) then
      raise exception 'Bad limits' using errcode = 'P0001', hint = 'bad_limits';
    end if;
  end loop;
  for k in select jsonb_object_keys(v_features) loop
    if k !~ '^[a-z][a-z0-9_]{1,40}$' or jsonb_typeof(v_features -> k) <> 'boolean' then
      raise exception 'Bad features' using errcode = 'P0001', hint = 'bad_features';
    end if;
  end loop;
  select * into v_old from public.plans where code = p_plan ->> 'code';
  if found then
    update public.plans set
      name_ar = p_plan ->> 'name_ar', name_en = p_plan ->> 'name_en',
      price_monthly = (p_plan ->> 'price_monthly')::bigint, price_yearly = (p_plan ->> 'price_yearly')::bigint,
      trial_days = coalesce((p_plan ->> 'trial_days')::integer, trial_days),
      limits = v_limits, features = v_features,
      is_active = coalesce((p_plan ->> 'is_active')::boolean, is_active),
      sort_order = coalesce((p_plan ->> 'sort_order')::integer, sort_order)
    where id = v_old.id
    returning id into v_id;
  else
    insert into public.plans (code, name_ar, name_en, price_monthly, price_yearly, trial_days, limits, features,
                              is_active, sort_order)
    values (p_plan ->> 'code', p_plan ->> 'name_ar', p_plan ->> 'name_en', (p_plan ->> 'price_monthly')::bigint,
            (p_plan ->> 'price_yearly')::bigint, coalesce((p_plan ->> 'trial_days')::integer, 14), v_limits,
            v_features, coalesce((p_plan ->> 'is_active')::boolean, true),
            coalesce((p_plan ->> 'sort_order')::integer, 0))
    returning id into v_id;
  end if;
  perform private.platform_audit(null, 'platform.plan_save', 'plans', v_id, to_jsonb(v_old), p_plan);
  return v_id;
exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then
  raise exception 'Bad plan' using errcode = 'P0001', hint = 'bad_plan';
end;
$$;

create function public.admin_save_platform_settings(p_settings jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.platform_settings%rowtype;
begin
  perform private.require_super_admin();
  select * into v_old from public.platform_settings where id for update;
  update public.platform_settings set
    payment_instructions = coalesce(p_settings -> 'payment_instructions', payment_instructions),
    vat_rate_bp = coalesce((p_settings ->> 'vat_rate_bp')::integer, vat_rate_bp),
    grace_days = coalesce((p_settings ->> 'grace_days')::integer, grace_days),
    cancel_after_days = coalesce((p_settings ->> 'cancel_after_days')::integer, cancel_after_days),
    seller = coalesce(p_settings -> 'seller', seller),
    updated_at = now(), updated_by = auth.uid()
  where id;
  perform private.platform_audit(null, 'platform.settings_save', 'platform_settings', null,
    to_jsonb(v_old), p_settings);
exception when check_violation or invalid_text_representation or numeric_value_out_of_range then
  raise exception 'Bad settings' using errcode = 'P0001', hint = 'bad_settings';
end;
$$;

-- Monthly-equivalent price an org pays now (after discount), 0 for trials, comps and lapsed orgs.
create function private.org_mrr(p_org_id uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select case when st ->> 'status' = 'active' and not (st ->> 'comp')::boolean and not (st ->> 'in_trial')::boolean
              then private.mul_div_half_up(
                     case s.billing_interval when 'year' then private.mul_div_half_up(p.price_yearly, 1, 12)
                                             else p.price_monthly end,
                     10000 - (st ->> 'discount_bp')::integer, 10000)
              else 0 end
  from public.subscriptions s join public.plans p on p.id = s.plan_id,
       lateral (select private.subscription_state(s.org_id) as st) x
  where s.org_id = p_org_id;
$$;

create function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  return (
    with st as (
      select s.org_id, private.subscription_state(s.org_id) as v from public.subscriptions s
    )
    select jsonb_build_object(
      'mrr', (select coalesce(sum(private.org_mrr(org_id)), 0) from st),
      'by_status', (select coalesce(jsonb_object_agg(k, n), '{}') from
                     (select v ->> 'status' as k, count(*) as n from st group by 1) x),
      'orgs', (select count(*) from public.organizations),
      'pending_payments', (select count(*) from public.billing_payments where status = 'pending'),
      'trials_ending', (select coalesce(jsonb_agg(jsonb_build_object('org_id', st.org_id, 'name', o.name,
                                                   'trial_ends_at', st.v -> 'trial_ends_at')
                                       order by st.v ->> 'trial_ends_at'), '[]')
                        from st join public.organizations o on o.id = st.org_id
                        where st.v ->> 'status' = 'trialing'
                          and (st.v ->> 'trial_ends_at')::timestamptz < now() + interval '7 days')));
end;
$$;

create function public.admin_orgs(p_search text default null, p_status text default null,
                                  p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_q text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform private.require_super_admin();
  return (
    with found_orgs as (
      select o.id, o.name, o.created_at, x.v
      from public.organizations o
      left join lateral (select private.subscription_state(o.id) as v) x on true
      where (v_q is null or o.name ilike '%' || v_q || '%' or o.id::text = v_q)
        and (p_status is null or x.v ->> 'status' = p_status)
    )
    select jsonb_build_object(
      'total', (select count(*) from found_orgs),
      'rows', (select coalesce(jsonb_agg(jsonb_build_object(
                  'org_id', r.id, 'name', r.name, 'created_at', r.created_at,
                  'status', r.v -> 'status', 'plan_code', r.v -> 'plan_code', 'interval', r.v -> 'interval',
                  'through', r.v -> 'through', 'trial_ends_at', r.v -> 'trial_ends_at', 'comp', r.v -> 'comp',
                  'mrr', private.org_mrr(r.id)) order by r.created_at desc), '[]')
               from (select * from found_orgs order by created_at desc
                     limit 50 offset (greatest(coalesce(p_page, 1), 1) - 1) * 50) r)));
end;
$$;

create function public.admin_org_detail(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  return (
    select jsonb_build_object(
      'org', jsonb_build_object('id', o.id, 'name', o.name, 'created_at', o.created_at),
      'state', private.subscription_state(o.id),
      'mrr', private.org_mrr(o.id),
      'usage', jsonb_build_object('max_stores', private.stores_in_use(o.id),
                                  'max_registers', private.registers_in_use(o.id),
                                  'max_users', private.staff_in_use(o.id)),
      'owners', (select coalesce(jsonb_agg(jsonb_build_object('name', p.full_name, 'email', u.email,
                                                              'primary', m.id = o.primary_owner_member_id)), '[]')
                 from public.org_members m join public.profiles p on p.id = m.user_id
                 join auth.users u on u.id = m.user_id
                 where m.org_id = o.id and m.role = 'owner' and m.status = 'active' and m.kind = 'person'),
      'stores', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'code', s.code,
                                                              'is_active', s.is_active) order by s.created_at), '[]')
                 from public.stores s where s.org_id = o.id),
      'last_sale_at', (select max(od.created_at) from public.orders od where od.org_id = o.id),
      'orders_30d', (select count(*) from public.orders od where od.org_id = o.id
                       and od.created_at > now() - interval '30 days'),
      'payments', (select coalesce(jsonb_agg(to_jsonb(b) - 'receipt_sha256' order by b.created_at desc), '[]')
                   from public.billing_payments b where b.org_id = o.id),
      'invoices', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'number', i.number,
                                                                'issued_at', i.issued_at, 'total', i.total)
                                             order by i.issued_at desc), '[]')
                   from public.billing_invoices i where i.org_id = o.id),
      'audit', (select coalesce(jsonb_agg(jsonb_build_object('action', a.action, 'created_at', a.created_at,
                                                             'actor_id', a.actor_id, 'new_data', a.new_data)
                                          order by a.created_at desc), '[]')
                from (select * from public.audit_log a where a.org_id = o.id and a.action like 'platform.%'
                      order by a.created_at desc limit 50) a))
    from public.organizations o where o.id = p_org_id);
end;
$$;

-- The approval queue, with warnings: the same reference or file on another (rejected) payment.
create function public.admin_payments(p_status text default 'pending', p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_super_admin();
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'org_id', b.org_id, 'org_name', o.name, 'kind', b.kind, 'plan_code', b.quote ->> 'plan_code',
      'interval', b.billing_interval, 'total', b.total, 'subtotal', b.subtotal, 'vat_amount', b.vat_amount,
      'quote', b.quote, 'method', b.method, 'reference', b.reference, 'receipt_path', b.receipt_path,
      'status', b.status, 'provider', b.provider, 'submitted_at', b.submitted_at, 'created_at', b.created_at,
      'reject_reason', b.reject_reason, 'decided_at', b.decided_at,
      'seen_reference', (select count(*) from public.billing_payments x
                         where x.id <> b.id and x.method = b.method and x.reference_norm = b.reference_norm),
      'seen_receipt', (select count(*) from public.billing_payments x
                       where x.id <> b.id and x.receipt_sha256 = b.receipt_sha256))
      order by coalesce(b.submitted_at, b.created_at)), '[]')
    from (select * from public.billing_payments
          where p_status is null or status = p_status
          order by coalesce(submitted_at, created_at) desc
          limit 50 offset (greatest(coalesce(p_page, 1), 1) - 1) * 50) b
    join public.organizations o on o.id = b.org_id);
end;
$$;

-- ===========================================================================
-- Provider webhooks (service role): each event once; amount must match.
-- ===========================================================================
create function public.billing_provider_event(p_provider text, p_event_id text, p_payment_id uuid, p_type text,
                                              p_amount bigint, p_provider_ref text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.billing_payments%rowtype;
  v_event uuid;
  v_result jsonb;
begin
  insert into private.billing_events (provider, event_id, payment_id, type, amount)
  values (p_provider, p_event_id, p_payment_id, p_type, p_amount)
  on conflict (provider, event_id) do nothing
  returning id into v_event;
  if v_event is null then
    return jsonb_build_object('ok', true, 'replayed', true);
  end if;
  select * into v from public.billing_payments where id = p_payment_id for update;
  if not found or v.provider <> p_provider then
    v_result := jsonb_build_object('ok', false, 'reason', 'not_found');
  elsif p_type = 'paid' then
    if p_amount is distinct from v.total then
      perform private.platform_audit(v.org_id, 'platform.payment_amount_mismatch', 'billing_payments', v.id, null,
        jsonb_build_object('provider', p_provider, 'event_id', p_event_id, 'amount', p_amount, 'expected', v.total));
      v_result := jsonb_build_object('ok', false, 'reason', 'amount_mismatch');
    elsif v.status not in ('awaiting_receipt', 'pending') then
      -- Money taken for a payment no longer open (canceled, rejected): the admins must settle it.
      if v.status <> 'approved' then
        perform private.platform_audit(v.org_id, 'platform.payment_paid_not_open', 'billing_payments', v.id, null,
          jsonb_build_object('provider', p_provider, 'event_id', p_event_id, 'amount', p_amount, 'status', v.status));
      end if;
      v_result := jsonb_build_object('ok', false, 'reason', 'not_pending');
    else
      if p_provider_ref is not null then
        update public.billing_payments set provider_ref = p_provider_ref where id = v.id;
      end if;
      v_result := private.approve_payment(v.id, p_provider);
    end if;
  elsif p_type = 'failed' then
    if v.status in ('awaiting_receipt', 'pending') then
      update public.billing_payments set status = 'rejected', reject_reason = 'payment_failed', decided_at = now(),
        decided_via = p_provider where id = v.id;
      perform private.queue_billing_email(v.org_id, 'payment_rejected',
        jsonb_build_object('payment_id', v.id, 'reason', 'payment_failed', 'total', v.total));
      v_result := jsonb_build_object('ok', true);
    else
      v_result := jsonb_build_object('ok', false, 'reason', 'not_pending');
    end if;
  else
    v_result := jsonb_build_object('ok', false, 'reason', 'unknown_type');
  end if;
  update private.billing_events set result = v_result ->> 'reason' where id = v_event;
  return v_result;
end;
$$;

-- Records a provider-side id for a charge the app created (service role).
create function public.billing_set_provider_ref(p_payment_id uuid, p_provider_ref text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.billing_payments set provider_ref = p_provider_ref
  where id = p_payment_id and provider_ref is null;
$$;

-- ===========================================================================
-- The clock (service role, hourly): persist statuses, apply due downgrades, queue emails.
-- ===========================================================================
create function public.billing_tick(p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  st jsonb;
  v_status text;
  v_changed integer := 0;
  v_emails integer := 0;
  v_downgrades integer := 0;
  v_pending public.plans%rowtype;
  v_key text;
  v_before integer;
begin
  select count(*) into v_before from private.email_outbox;
  for r in select s.* from public.subscriptions s order by s.org_id for update loop
    -- A scheduled change takes effect when the paid period ends (if usage still fits).
    if r.pending_plan_id is not null and r.current_period_end is not null and r.current_period_end <= p_now then
      select * into v_pending from public.plans where id = r.pending_plan_id;
      if private.over_limits(r.org_id, v_pending.limits) = '{}'::jsonb
         and private.is_downgrade((select p from public.plans p where p.id = r.plan_id), r.billing_interval,
                                  v_pending, r.pending_interval) then
        update public.subscriptions set plan_id = r.pending_plan_id, billing_interval = r.pending_interval,
          pending_plan_id = null, pending_interval = null where org_id = r.org_id;
        v_downgrades := v_downgrades + 1;
      end if;
    end if;

    st := private.subscription_state(r.org_id, p_now);
    v_status := st ->> 'status';
    if v_status is distinct from r.status::text then
      update public.subscriptions set status = v_status::public.subscription_status,
        canceled_at = case when v_status = 'canceled' then coalesce(canceled_at, p_now) end
      where org_id = r.org_id;
      v_changed := v_changed + 1;
    end if;

    v_key := left(st ->> 'through', 10);
    if v_status = 'trialing' and (st ->> 'through')::timestamptz <= p_now + interval '3 days' then
      perform private.queue_billing_email(r.org_id, 'trial_ending', jsonb_build_object('at', st -> 'through'), v_key);
    elsif v_status = 'active' and not (st ->> 'in_trial')::boolean and not (st ->> 'comp')::boolean
          and (st ->> 'through')::timestamptz <= p_now + interval '7 days' then
      perform private.queue_billing_email(r.org_id, 'renewal_due', jsonb_build_object('at', st -> 'through'), v_key);
    elsif v_status = 'past_due' and (st ->> 'restrict_at')::timestamptz <= p_now + interval '2 days' then
      perform private.queue_billing_email(r.org_id, 'grace_ending',
        jsonb_build_object('at', st -> 'restrict_at'), left(st ->> 'restrict_at', 10));
    elsif v_status = 'restricted' then
      perform private.queue_billing_email(r.org_id, 'restricted',
        jsonb_build_object('at', st -> 'restrict_at', 'reason', st -> 'admin_restricted_reason'),
        left(st ->> 'restrict_at', 10));
    end if;
  end loop;
  v_emails := (select count(*) from private.email_outbox) - v_before;
  return jsonb_build_object('status_changes', v_changed, 'emails', v_emails, 'downgrades', v_downgrades);
end;
$$;

-- ===========================================================================
-- Restricted orgs can't grow; what the tills rang up keeps syncing and is flagged.
-- ===========================================================================
create function private.assert_not_restricted(p_org_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if private.org_restricted(p_org_id) then
    raise exception 'Subscription restricted' using errcode = 'P0001', hint = 'subscription_restricted';
  end if;
end;
$$;

create function private.block_when_restricted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'org_members' then
    if new.kind = 'person' and new.status = 'active' and (tg_op = 'INSERT' or old.status <> 'active') then
      perform private.assert_not_restricted(new.org_id);
    end if;
  elsif tg_table_name in ('registers', 'stores') then
    if new.is_active and (tg_op = 'INSERT' or not old.is_active) then
      perform private.assert_not_restricted(new.org_id);
    end if;
  else
    perform private.assert_not_restricted(new.org_id);
  end if;
  return null;
end;
$$;
create trigger block_when_restricted after insert or update of status on public.org_members
  for each row execute function private.block_when_restricted();
create trigger block_when_restricted after insert or update of is_active on public.registers
  for each row execute function private.block_when_restricted();
create trigger block_when_restricted after insert or update of is_active on public.stores
  for each row execute function private.block_when_restricted();
create trigger block_when_restricted after insert on public.invitations
  for each row execute function private.block_when_restricted();
create trigger block_when_restricted after insert on public.pairing_codes
  for each row execute function private.block_when_restricted();

alter table public.sync_flags drop constraint sync_flags_kind_check;
alter table public.sync_flags add constraint sync_flags_kind_check check (kind in (
  'negative_stock', 'price_differs', 'inactive_item', 'inactive_customer', 'late_shift',
  'receipt_number_conflict', 'offline_approval', 'member_inactive', 'revoked_key', 'approver_inactive',
  'variance_pending', 'closed_by_other', 'other_cashier', 'billing_restricted'));

-- A sale, return or shift the till started after the org was restricted: kept, flagged for the owner.
create function private.flag_when_restricted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_at timestamptz;
begin
  -- Separate statements: a record field is resolved when its statement runs (shifts have no client time).
  if tg_table_name = 'shifts' then
    v_at := new.opened_at;
  else
    v_at := coalesce(new.client_created_at, new.created_at);
  end if;
  if private.org_restricted(new.org_id, v_at) then
    insert into public.sync_flags (org_id, store_id, register_id, order_id, kind, detail)
    values (new.org_id, new.store_id, new.register_id,
            case when tg_table_name = 'orders' then new.id end, 'billing_restricted',
            jsonb_build_object('entity', tg_table_name, 'id', new.id, 'at', v_at));
  end if;
  return null;
end;
$$;
create trigger flag_when_restricted after insert on public.orders
  for each row execute function private.flag_when_restricted();
create trigger flag_when_restricted after insert on public.returns
  for each row execute function private.flag_when_restricted();
create trigger flag_when_restricted after insert on public.shifts
  for each row execute function private.flag_when_restricted();

-- ===========================================================================
-- Feature flags: loss prevention (the export flag is a UI gate: exports are built in the browser).
-- ===========================================================================
alter function public.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid) set schema private;
alter function private.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid)
  rename to loss_prevention_summary_v1;
alter function public.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer)
  set schema private;
alter function private.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer)
  rename to loss_prevention_events_v1;
revoke all on function private.loss_prevention_summary_v1(uuid, timestamptz, timestamptz, uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.loss_prevention_events_v1(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer)
  from public, anon, authenticated;

create function private.require_feature(p_org_id uuid, p_key text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.plan_feature(p_org_id, p_key) then
    raise exception 'Not in plan' using errcode = 'P0001', hint = 'feature_not_in_plan';
  end if;
end;
$$;

create function public.loss_prevention_summary(p_org_id uuid, p_from timestamptz, p_to timestamptz,
                                               p_store_id uuid default null, p_register_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.has_role(p_org_id, 'owner', 'manager') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.require_feature(p_org_id, 'loss_prevention');
  return private.loss_prevention_summary_v1(p_org_id, p_from, p_to, p_store_id, p_register_id);
end;
$$;

create function public.loss_prevention_events(p_org_id uuid, p_from timestamptz, p_to timestamptz,
                                              p_store_id uuid default null, p_register_id uuid default null,
                                              p_member_id uuid default null, p_kind text default null,
                                              p_page integer default 1)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.has_role(p_org_id, 'owner', 'manager') then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  perform private.require_feature(p_org_id, 'loss_prevention');
  return private.loss_prevention_events_v1(p_org_id, p_from, p_to, p_store_id, p_register_id, p_member_id,
                                           p_kind, p_page);
end;
$$;

-- ===========================================================================
-- pos_sync_pull v4: v3 + the billing state the till caches (grace and restriction offline).
-- ===========================================================================
alter function public.pos_sync_pull(uuid, text, text, jsonb, integer) set schema private;
alter function private.pos_sync_pull(uuid, text, text, jsonb, integer) rename to pos_sync_pull_v3;
revoke all on function private.pos_sync_pull_v3(uuid, text, text, jsonb, integer) from public, anon, authenticated;

create function public.pos_sync_pull(p_register_id uuid, p_since text, p_upper text, p_after jsonb,
                                     p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb := private.pos_sync_pull_v3(p_register_id, p_since, p_upper, p_after, p_limit);
  st jsonb := private.subscription_state((select r.org_id from public.registers r where r.id = p_register_id));
begin
  return v_result || jsonb_build_object('billing', case when st is null then null else jsonb_build_object(
    'status', st -> 'status', 'restrict_at', st -> 'restrict_at', 'grace_ends_at', st -> 'grace_ends_at',
    'through', st -> 'through', 'admin_restricted', st -> 'admin_restricted', 'server_now', now()) end);
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
-- Kept closed (0023, 0024), and the billing writers: definer functions and triggers only.
revoke execute on function private.rpt_apply_orders(uuid[]), private.rpt_apply_order_items(uuid[]),
  private.rpt_apply_returns(uuid[]), private.rpt_apply_return_items(uuid[]), private.rpt_apply_payments(uuid[]),
  private.rpt_refresh_day(uuid, date), private.rebuild_report_rollups(uuid) from authenticated, service_role;
revoke execute on function private.rpt_window(uuid, timestamptz, timestamptz), private.dashboard_kpis(uuid[], timestamptz)
  from authenticated, service_role;
revoke execute on function private.approve_payment(uuid, text), private.admin_subscription_change(uuid, text, jsonb),
  private.queue_billing_email(uuid, text, jsonb, text), private.platform_audit(uuid, text, text, uuid, jsonb, jsonb),
  private.loss_prevention_summary_v1(uuid, timestamptz, timestamptz, uuid, uuid),
  private.loss_prevention_events_v1(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer),
  private.pos_sync_pull_v3(uuid, text, text, jsonb, integer)
  from authenticated, service_role;
revoke all on function private.pos_sync_pull_v2(uuid, text, text, jsonb, integer) from authenticated;
revoke all on function private.claim_register_v1(uuid, uuid, boolean) from authenticated;
revoke all on function private.enroll_till_key_v1(uuid, uuid, uuid, text, text, jsonb) from authenticated;
revoke all on function public.is_platform_admin() from public, anon;
grant execute on function public.is_platform_admin() to authenticated;
revoke all on function public.billing_status(uuid) from public, anon;
grant execute on function public.billing_status(uuid) to authenticated;
revoke all on function public.billing_overview(uuid) from public, anon;
grant execute on function public.billing_overview(uuid) to authenticated;
revoke all on function public.quote_plan_change(uuid, text, public.billing_interval) from public, anon;
grant execute on function public.quote_plan_change(uuid, text, public.billing_interval) to authenticated;
revoke all on function public.start_payment(uuid, text, public.billing_interval, uuid, text) from public, anon;
grant execute on function public.start_payment(uuid, text, public.billing_interval, uuid, text) to authenticated;
revoke all on function public.submit_payment_receipt(uuid, uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.submit_payment_receipt(uuid, uuid, text, text, text, text) to service_role;
revoke all on function public.cancel_payment(uuid) from public, anon;
grant execute on function public.cancel_payment(uuid) to authenticated;
revoke all on function public.schedule_downgrade(uuid, text, public.billing_interval) from public, anon;
grant execute on function public.schedule_downgrade(uuid, text, public.billing_interval) to authenticated;
revoke all on function public.cancel_scheduled_change(uuid) from public, anon;
grant execute on function public.cancel_scheduled_change(uuid) to authenticated;

revoke all on function public.admin_approve_payment(uuid) from public, anon;
grant execute on function public.admin_approve_payment(uuid) to authenticated;
revoke all on function public.admin_reject_payment(uuid, text) from public, anon;
grant execute on function public.admin_reject_payment(uuid, text) to authenticated;
revoke all on function public.admin_refund_payment(uuid, bigint, text) from public, anon;
grant execute on function public.admin_refund_payment(uuid, bigint, text) to authenticated;
revoke all on function public.admin_extend_trial(uuid, integer) from public, anon;
grant execute on function public.admin_extend_trial(uuid, integer) to authenticated;
revoke all on function public.admin_set_comp(uuid, timestamptz, text) from public, anon;
grant execute on function public.admin_set_comp(uuid, timestamptz, text) to authenticated;
revoke all on function public.admin_set_discount(uuid, integer, timestamptz) from public, anon;
grant execute on function public.admin_set_discount(uuid, integer, timestamptz) to authenticated;
revoke all on function public.admin_restrict(uuid, text) from public, anon;
grant execute on function public.admin_restrict(uuid, text) to authenticated;
revoke all on function public.admin_restore(uuid) from public, anon;
grant execute on function public.admin_restore(uuid) to authenticated;
revoke all on function public.admin_save_plan(jsonb) from public, anon;
grant execute on function public.admin_save_plan(jsonb) to authenticated;
revoke all on function public.admin_save_platform_settings(jsonb) from public, anon;
grant execute on function public.admin_save_platform_settings(jsonb) to authenticated;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;
revoke all on function public.admin_orgs(text, text, integer) from public, anon;
grant execute on function public.admin_orgs(text, text, integer) to authenticated;
revoke all on function public.admin_org_detail(uuid) from public, anon;
grant execute on function public.admin_org_detail(uuid) to authenticated;
revoke all on function public.admin_payments(text, integer) from public, anon;
grant execute on function public.admin_payments(text, integer) to authenticated;

-- Server only.
revoke all on function public.billing_provider_event(text, text, uuid, text, bigint, text) from public, anon, authenticated;
grant execute on function public.billing_provider_event(text, text, uuid, text, bigint, text) to service_role;
revoke all on function public.billing_set_provider_ref(uuid, text) from public, anon, authenticated;
grant execute on function public.billing_set_provider_ref(uuid, text) to service_role;
revoke all on function public.billing_tick(timestamptz) from public, anon, authenticated;
grant execute on function public.billing_tick(timestamptz) to service_role;

revoke all on function public.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid) from public, anon;
grant execute on function public.loss_prevention_summary(uuid, timestamptz, timestamptz, uuid, uuid) to authenticated;
revoke all on function public.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer) from public, anon;
grant execute on function public.loss_prevention_events(uuid, timestamptz, timestamptz, uuid, uuid, uuid, text, integer) to authenticated;
revoke all on function public.pos_sync_pull(uuid, text, text, jsonb, integer) from public, anon;
grant execute on function public.pos_sync_pull(uuid, text, text, jsonb, integer) to authenticated;
