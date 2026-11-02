# Phase 6 — Reports & dashboard

Status: **Approved and implemented (2026-11-01).** Deviations from this plan:
- One generic page `/reports/[report]` with one builder per report (`src/features/reports/builders.ts`), not one
  route file per report. Discounts and returns reuse `report_sales` / `report_cashiers` / `report_items` instead of
  their own RPCs; stock is one RPC (`report_stock`) with views valuation / low / dead / slow / negative.
- Sales rows are not refused on UPDATE: a void or a fix as postgres recomputes the store-days it touched
  (`private.rpt_refresh_day`), so voids (a later phase) and data fixes keep the rollups right.
- The till's own time (`client_created_at`) decides the day for returns too; `report_completeness` also counts
  unsettled refused returns and exchanges.
- Exchanges are covered by the same triggers (a return row + an order row); the pgTAP file tests sales, returns
  (restock + damaged) and a void against the raw rows.

## Context
Phases 1–5 record every sale, return, payment, shift and stock movement, but owners have no way to read them: `/`
is a placeholder and the only views are `/shifts` and `/loss-prevention`. Phase 6 adds a dashboard and filterable
reports, with Excel and print/PDF export, built for shops that close after midnight. Authorization stays in the
database, and every report must answer in under 2 s with 1M orders.

Branch `phase-6-reports` from up-to-date `main`. Plan copied to `docs/phase6-plan.md`. **No new dependency**: Excel
uses `write-excel-file` (already used by the import/export feature), PDF is a print view, and charts are plain
SVG/CSS.

Decisions (2026-11-01, user):
- **Sale time = till time**: `coalesce(client_created_at, completed_at)` for orders and
  `coalesce(client_created_at, created_at)` for returns. The server already clamps till times to the last 30 days and
  at most 5 minutes ahead (`private.clamp_device_time`). An offline sale lands on the day it was rung up, so a late
  sync can change a past day. The "unsynced" warning covers that.
- **PDF = print view** (browser "Save as PDF"). RTL and Arabic fonts come out right.
- **Day cutoff** per store, whole hours 0–6, **default 4**. Existing stores get 4.

Already in place (reused, not rebuilt):
- The cost snapshot exists: `order_items.unit_cost` is set by `complete_order` from the variant's cost at the time of
  sale (per piece, or per kg). Returns have no cost column yet, so one is added.
- `register_sync_status` / `registerHealth` (`src/features/sync/queries.ts`) gives pending counts and stale
  registers.
- `search_inventory` handles low stock, and `private.user_store_ids('{owner,manager}')` scopes access (the same
  pattern as `loss_prevention_summary` in `…0020`).

## 1. Definitions (shared by SQL and TS, tested with the same vectors)
- **Time zone** is always `Africa/Cairo` (`private.report_tz()`), and DST is handled by `at time zone`.
- **Business date** = local date of `(local time − cutoff hours)`. With cutoff 4, a sale at 03:59 on the 5th counts
  on the 4th, and one at 04:00 counts on the 5th.
- **Line cost**: unit → `qty × unit_cost`, weight → `round_half_up(grams × unit_cost_per_kg / 1000)`. A null cost
  counts as 0, and the report shows "N lines without cost (revenue X)" so profit is never silently inflated.
- **Sales** = Σ `orders.total` (tax included). **Net (ex tax)** = total − tax. **Discounts** = Σ `discount_total`.
- **Returns** = Σ `returns.total` with refund tax. **Returned cost** is subtracted only for `restock` lines: a
  `damaged` line's cost stays a loss.
- **Gross profit** = (net ex tax − refunds ex tax) − (cost − restocked returned cost). **Margin** = profit / net
  revenue ex tax.
- **Exchange credit** (`method = exchange`) is shown as its own payment row and is never counted as cash.
- Only completed orders and completed returns count.

TS: `src/lib/business-day.ts` (`businessDate`, `businessRange`, `lineCost`, `profit`), with the vectors shared with
pgTAP like `pricing.ts`.

## 2. Migration `20261103000023_reports.sql`
**Settings**
- `stores.day_cutoff_hour smallint not null default 4 check (between 0 and 6)`. The setting goes on the store card
  in `/settings/pos` (owner/manager with branch access), saved through RPC `set_store_day_cutoff` (audited).
- `return_items.unit_cost bigint`, filled by a BEFORE INSERT trigger: `coalesce(order_items.unit_cost,
  variant.cost)`. Backfilled for existing rows. `complete_return` is not touched.

**Rollups, cutoff-independent.** These are tables in `private` (not exposed, RLS forced, no policies), read only by
security-definer report RPCs. They are keyed by **local date + hour bucket**, not by business date, so a cutoff change
applies to history at once with no rebuild:
- `private.rpt_sales_hourly (store_id, register_id, member_id, local_date, hour 0–23)`: orders, total, subtotal,
  discount_total, order_discount, discounted_orders, approved_discounts, tax_total, cost, lines, cost_missing_lines,
  cost_missing_revenue, returns, refund_total, refund_tax, returned_cost.
- `private.rpt_items_daily (store_id, register_id, member_id, local_date, early_hour 0–6, variant_id, tax_rate_bp)`:
  qty, revenue, tax, discount, cost, cost_missing; returned_qty, refund, refund_tax, returned_cost.
  `early_hour = least(hour, 6)`, so business date = `local_date − (early_hour < cutoff)`. This works because the
  cutoff is at most 6, and the row count stays close to daily.
- `private.rpt_payments_daily (…same key…, kind, method)`: amount, count.
- `private.rpt_customers_daily (…same key…, customer_id)`: orders, total, profit inputs.
- `member_id` is the cashier (`org_members` row of `orders.created_by`; `returns.member_id`), and `org_id` is carried
  on every row.

**Maintenance.** AFTER INSERT **statement-level** triggers with transition tables on `orders`, `order_items`,
`payments`, `returns` and `return_items` do `insert … on conflict do update` (rows sorted by key, so there are no
deadlocks). Every key contains `register_id`, so two tills never contend for the same row. Sales data is insert-only
(no UPDATE/DELETE: rules 9 and 11), so inserts are the only events. `private.rebuild_report_rollups(p_org_id)` is a
set-based rebuild, used by the migration backfill, the perf seed and the consistency test.

**Report RPCs** (security definer, `search_path=''`, plpgsql):
- Each one starts with `private.report_scope(p_org_id, p_store_id)` and returns the allowed stores:
  - owner: every store in the org; manager: their `member_stores` only.
  - cashier, device or another org: `42501 not_allowed`.
  - A manager asking for another branch also gets `not_allowed`.
- Common arguments: `p_from date, p_to date` (business dates, at most 366 days), `p_store_id, p_register_id,
  p_member_id`.
- `report_dashboard(p_org_id, p_store_id)`:
  - Today (each store's own business date) up to the current hour, compared with yesterday and the same weekday last
    week up to the same hour: sales, orders, average ticket, gross profit and returns.
  - Today's hourly series with yesterday's.
  - A per-store breakdown, a low-stock count with the top 10, and register sync health.
- `report_sales(…, p_group 'day'|'hour'|'weekday')`.
- `report_items(…, p_by 'product'|'category')`: qty (pieces), kg (weight), revenue, cost, profit, margin and returns,
  for the top N plus the total.
- `report_cashiers`, `report_payments`, `report_discounts`, `report_returns`, `report_taxes` (by rate).
- `report_customers(…, p_limit)`.
- `report_inventory(p_kind 'valuation'|'low'|'dead', p_days)`:
  - valuation at current cost from `inventory_levels` (negatives count as 0 and are listed);
  - dead = stock > 0 and no sale in N days;
  - slow movers = days of cover.
- `report_movements`: non-sale ledger rows, paginated. New partial index `inventory_movements (store_id, created_at)
  where type <> 'sale'`.
- `report_shifts`: Z history with expected, counted, variance and status, from `shifts` (small table).
- `report_completeness(p_org_id, p_store_id, p_from, p_to)`: the data behind the warning in §4.
- Period comparison: the page calls the same RPC for the previous period of equal length (or the same period last
  year). `compare=prev|year|none`.

`pnpm db:types` after the migration.

## 3. UI
- **`/` dashboard** (owner/manager; cashiers keep today's simple home). It has:
  - KPI cards with ▲/▼ against yesterday and last week, and the hourly bar chart (SVG, today vs yesterday).
  - A store table, low-stock list, register sync list, and the sync banner (existing).
- **`/reports`** (`requireBackOffice`, sidebar group "Reports", editor-only) with sub-routes `sales`, `products`,
  `categories`, `cashiers`, `payments`, `discounts`, `returns`, `taxes`, `inventory`, `movements`, `shifts` and
  `customers`.
  - Each page shares a filter bar: `?from&to&store&register&cashier&compare&group`, through `useUrlParams`. Dates use
    the existing `date-range.tsx`.
  - Pages render on the server.
- `src/features/reports/`:
  - `queries.ts` (RPC calls, typed);
  - `definitions.ts` (one column spec per report that drives the table, the Excel export and the print view, like
    `import-export/columns.ts`);
  - `components/` (filter bar, KPI card, comparison delta, bar chart, report table, export menu).
- **Export**: Excel (`.xlsx` through `write-excel-file`, numbers as EGP with 2 decimals and kg with 3, CSV formula
  escaping reused) and **Print / PDF** (an `@media print` layout with a header showing org, branch, period, filters,
  print time and warnings).
- All text goes in `ar.json` and `en.json`. Formatting goes through `formatEgp` / `formatWeight` /
  `formatDateTime`, and the layout uses logical CSS only.

## 4. Unsynced-data warning
`report_completeness` returns, for the stores in scope:
- registers with pending outbox rows (from the heartbeat), with the oldest pending time;
- registers silent longer than `sync_alert_hours` with a shift open;
- unresolved `sync_failures` of sale, return or exchange kind whose till time falls in the range.

If any of these exist, the dashboard and every report show a banner: "Numbers may be incomplete: …". The banner
links to `/sync`, and it is also printed in exports.

## 5. Permissions
- Database: every report RPC goes through `report_scope`. Cashiers and devices are refused, and managers are limited
  to their branches. Super admins are out of scope for now.
- App: `/reports/**` and the dashboard data use `requireBackOffice()`, and a cashier is redirected to `/`. The
  sidebar hides the group (UI only).

## 6. Performance
- `supabase/scripts/perf-reports.sql` seeds a scratch org:
  - 3 stores, 6 registers, 12 cashiers, 2,000 variants and 1,000,000 orders over 400 days;
  - about 2.5M lines, payments, 2% returns and customers;
  - inserted set-based with triggers off, then `rebuild_report_rollups`.
- It then times every report RPC (year range, all stores, and one register/cashier) with `clock_timestamp()` and
  fails if any takes ≥ 2 s. It also times `complete_order` before and after, to check the triggers' cost on the sale
  path stays small.

## 7. Tests
- **pgTAP `17_reports.test.sql`**:
  - **Totals vs raw**: sales through `complete_order` (unit + weight, line and order discounts, tax included/added,
    split tenders, customer, null cost), `complete_return` (restock + damaged, partial) and `complete_exchange`. Every
    report figure is compared in piasters with direct SQL over `orders`, `order_items`, `payments`, `returns` and
    `return_items`. Trigger-built rollups are compared with `rebuild_report_rollups` output.
  - **Cutoff edges**: with cutoff 4, sales at 23:59, 00:00, 03:59, 04:00 and 04:01 Cairo time land on the right
    days. Cutoff 0 means calendar days. Changing the cutoff re-buckets history with no rebuild. Cutoffs 7 and −1 are
    refused. A DST-transition date is covered.
  - **Permissions**: cashier, device, another org's owner, and a manager on another branch are each refused (whole
    org and that branch). A manager sees only their branches. `anon` has no execute.
  - The `private` rollups are not readable by `authenticated`.
- **Vitest** `tests/unit/reports.test.ts`: business-day and line-cost vectors (shared), comparison deltas, export cell
  formatting.
- **Playwright** `tests/e2e/reports.spec.ts`:
  - The owner sells on the till, then the dashboard shows that sale's total.
  - The sales report matches, and the Excel download has the right sum.
  - Print view renders.
  - A cashier opening `/reports` is redirected.
  - A pending offline sale shows the warning.
- `00_rls_coverage` stays green.

## 8. Docs
- CLAUDE.md: migration row, a "Reports (Phase 6)" section (definitions, rollups, cutoff, sale time), roadmap update.
- `docs/phase6-plan.md`.

## Verification / merge
`pnpm typecheck && pnpm lint && pnpm test && pnpm db:reset && pnpm test:db && pnpm build`, then `perf-reports.sql`
(all < 2 s, with the timings reported).

Before merging:
- browser run-through of the dashboard and each report in AR/EN;
- independent review, with fixes;
- the **merge gate**: no servers on 3000/3100, `pnpm build`, `pnpm db:reset`, full `pnpm test:e2e`.

Then merge `phase-6-reports` into `main` and push `origin main`.
