-- 0008 Row Level Security for every table.
--
-- Conventions:
--   * Policies target `authenticated` only. `anon` has no table privileges at all.
--   * Membership checks use `x in (select private.user_org_ids(...))` /
--     `private.user_store_ids(...)` so the set is evaluated once per statement.
--   * Super admin (platform_admins) can READ everything; it writes only platform
--     tables (plans, subscriptions). It never writes a shop's sales data.
--   * No DELETE policies on sales data. Deactivate or change status instead.

-- anon never touches tables directly.
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
alter default privileges in schema public revoke all on tables from anon;
alter default privileges in schema public revoke all on sequences from anon;

-- Enable + force RLS on every table in public.
do $$
declare
  t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t.tablename);
    execute format('alter table public.%I force row level security', t.tablename);
  end loop;
end;
$$;

-- ===========================================================================
-- Identity
-- ===========================================================================
create policy profiles_select on public.profiles for select to authenticated
  using (
    id = (select auth.uid())
    or private.shares_org_with(id)
    or (select private.is_super_admin())
  );
create policy profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

create policy platform_admins_select on public.platform_admins for select to authenticated
  using (user_id = (select auth.uid()) or (select private.is_super_admin()));

-- ===========================================================================
-- Tenancy
-- ===========================================================================
create policy organizations_select on public.organizations for select to authenticated
  using (id in (select private.user_org_ids()) or (select private.is_super_admin()));
-- Inserts happen only through public.create_organization() (security definer).
create policy organizations_update on public.organizations for update to authenticated
  using (id in (select private.user_org_ids('{owner}')))
  with check (id in (select private.user_org_ids('{owner}')));

create policy org_members_select on public.org_members for select to authenticated
  using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));
create policy org_members_insert on public.org_members for insert to authenticated
  with check (org_id in (select private.user_org_ids('{owner}')));
create policy org_members_update on public.org_members for update to authenticated
  using (org_id in (select private.user_org_ids('{owner}')))
  with check (org_id in (select private.user_org_ids('{owner}')));
create policy org_members_delete on public.org_members for delete to authenticated
  using (org_id in (select private.user_org_ids('{owner}')));

create policy member_stores_select on public.member_stores for select to authenticated
  using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));
create policy member_stores_insert on public.member_stores for insert to authenticated
  with check (org_id in (select private.user_org_ids('{owner}')));
create policy member_stores_delete on public.member_stores for delete to authenticated
  using (org_id in (select private.user_org_ids('{owner}')));

create policy stores_select on public.stores for select to authenticated
  using (id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy stores_insert on public.stores for insert to authenticated
  with check (org_id in (select private.user_org_ids('{owner}')));
create policy stores_update on public.stores for update to authenticated
  using (id in (select private.user_store_ids('{owner,manager}')))
  with check (id in (select private.user_store_ids('{owner,manager}')));

create policy registers_select on public.registers for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy registers_insert on public.registers for insert to authenticated
  with check (store_id in (select private.user_store_ids('{owner,manager}')));
create policy registers_update on public.registers for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

-- ===========================================================================
-- Catalog (org-level)
-- ===========================================================================
do $$
declare
  t text;
begin
  foreach t in array array['categories', 'products', 'product_variants'] loop
    execute format($f$
      create policy %1$s_select on public.%1$I for select to authenticated
        using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));
      create policy %1$s_insert on public.%1$I for insert to authenticated
        with check (org_id in (select private.user_org_ids('{owner,manager}')));
      create policy %1$s_update on public.%1$I for update to authenticated
        using (org_id in (select private.user_org_ids('{owner,manager}')))
        with check (org_id in (select private.user_org_ids('{owner,manager}')));
    $f$, t);
  end loop;
end;
$$;

-- ===========================================================================
-- Inventory (branch-level)
-- ===========================================================================
create policy inventory_levels_select on public.inventory_levels for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
-- No write policies: maintained only by the movements trigger.

create policy inventory_movements_select on public.inventory_movements for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
-- Manual stock entries only. Sale/return movements are written by sales RPCs (Phase 3/5).
create policy inventory_movements_insert on public.inventory_movements for insert to authenticated
  with check (
    store_id in (select private.user_store_ids('{owner,manager}'))
    and created_by = (select auth.uid())
    and type in ('opening', 'purchase', 'adjustment', 'waste', 'transfer_in', 'transfer_out')
    and order_id is null
    and return_id is null
  );

-- ===========================================================================
-- Customers (org-level; cashiers can add/edit)
-- ===========================================================================
create policy customers_select on public.customers for select to authenticated
  using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));
create policy customers_insert on public.customers for insert to authenticated
  with check (org_id in (select private.user_org_ids()));
create policy customers_update on public.customers for update to authenticated
  using (org_id in (select private.user_org_ids()))
  with check (org_id in (select private.user_org_ids()));

-- ===========================================================================
-- Sales (branch-level)
-- ===========================================================================
create policy shifts_select on public.shifts for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy shifts_insert on public.shifts for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and opened_by = (select auth.uid())
    and status = 'open'
  );
create policy shifts_update on public.shifts for update to authenticated
  using (
    (opened_by = (select auth.uid()) and store_id in (select private.user_store_ids()))
    or store_id in (select private.user_store_ids('{owner,manager}'))
  )
  with check (
    (opened_by = (select auth.uid()) and store_id in (select private.user_store_ids()))
    or store_id in (select private.user_store_ids('{owner,manager}'))
  );

create policy orders_select on public.orders for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy orders_insert on public.orders for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and created_by = (select auth.uid())
  );
create policy orders_update on public.orders for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

create policy order_items_select on public.order_items for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy order_items_insert on public.order_items for insert to authenticated
  with check (store_id in (select private.user_store_ids()));
create policy order_items_update on public.order_items for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

create policy payments_select on public.payments for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy payments_insert on public.payments for insert to authenticated
  with check (
    store_id in (select private.user_store_ids())
    and created_by = (select auth.uid())
    and (kind = 'sale' or store_id in (select private.user_store_ids('{owner,manager}')))
  );
create policy payments_update on public.payments for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

create policy returns_select on public.returns for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy returns_insert on public.returns for insert to authenticated
  with check (
    store_id in (select private.user_store_ids('{owner,manager}'))
    and created_by = (select auth.uid())
  );
create policy returns_update on public.returns for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

create policy return_items_select on public.return_items for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy return_items_insert on public.return_items for insert to authenticated
  with check (store_id in (select private.user_store_ids('{owner,manager}')));
create policy return_items_update on public.return_items for update to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')))
  with check (store_id in (select private.user_store_ids('{owner,manager}')));

-- ===========================================================================
-- Billing
-- ===========================================================================
create policy plans_select on public.plans for select to authenticated
  using (is_active or (select private.is_super_admin()));
create policy plans_insert on public.plans for insert to authenticated
  with check ((select private.is_super_admin()));
create policy plans_update on public.plans for update to authenticated
  using ((select private.is_super_admin()))
  with check ((select private.is_super_admin()));

create policy subscriptions_select on public.subscriptions for select to authenticated
  using (org_id in (select private.user_org_ids()) or (select private.is_super_admin()));
create policy subscriptions_insert on public.subscriptions for insert to authenticated
  with check ((select private.is_super_admin()));
create policy subscriptions_update on public.subscriptions for update to authenticated
  using ((select private.is_super_admin()))
  with check ((select private.is_super_admin()));

-- ===========================================================================
-- Audit
-- ===========================================================================
create policy audit_log_select on public.audit_log for select to authenticated
  using (
    org_id in (select private.user_org_ids('{owner,manager}'))
    or (select private.is_super_admin())
  );

-- Re-apply function grants so functions created after 0002 follow the same rule.
revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
