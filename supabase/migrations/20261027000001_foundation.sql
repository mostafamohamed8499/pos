-- 0001 Foundation: extensions, private schema, enums, generic trigger functions.

create extension if not exists pg_trgm with schema extensions;

-- Helper functions used by RLS live here. This schema is NOT exposed through the
-- Data API (only `public` is), so these functions can't be called over HTTP.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
create type public.org_role as enum ('owner', 'manager', 'cashier');
create type public.member_status as enum ('active', 'disabled');
create type public.sell_by as enum ('unit', 'weight');
create type public.movement_type as enum (
  'opening', 'purchase', 'sale', 'return', 'adjustment', 'waste', 'transfer_in', 'transfer_out'
);
create type public.shift_status as enum ('open', 'closed');
create type public.order_status as enum ('open', 'completed', 'voided');
create type public.payment_kind as enum ('sale', 'refund');
create type public.payment_method as enum ('cash', 'card', 'instapay', 'wallet', 'other');
create type public.payment_status as enum ('completed', 'voided');
create type public.return_status as enum ('completed', 'voided');
create type public.subscription_status as enum ('trialing', 'active', 'past_due', 'canceled');

-- ---------------------------------------------------------------------------
-- Generic trigger functions
-- ---------------------------------------------------------------------------
create function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Sales data is never hard-deleted: use status fields instead.
create function private.prevent_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Rows in %.% cannot be deleted; change their status instead', tg_table_schema, tg_table_name
    using errcode = 'P0001';
end;
$$;

-- Ledger rows (inventory_movements, audit_log) are append-only.
create function private.prevent_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Rows in %.% are immutable', tg_table_schema, tg_table_name
    using errcode = 'P0001';
end;
$$;
