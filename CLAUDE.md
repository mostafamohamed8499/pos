# [POS_NAME] — engineering guide

Multi-tenant SaaS point of sale for Egyptian retail shops, sold on monthly subscriptions.
First niche: shops that sell **by weight** (nuts, spices, coffee, sweets) as well as by unit.
Will later integrate with the accounting app **Footed**. Product name is still a placeholder.

@AGENTS.md

## Stack

- **Next.js 16 (App Router) + TypeScript (strict)**: read `node_modules/next/dist/docs/` before using a Next API. This version differs from older training data:
  - `src/proxy.ts` replaces `middleware.ts` (Node runtime, export named `proxy`).
  - **Cache Components is OFF** (`next.config.ts`). Every screen is per-user behind login, and the root layout reads the locale cookie to set `<html lang dir>`. Revisit only together with Phase 4 offline work.
  - Typed route helpers (`PageProps<"/login">`, `LayoutProps`, `RouteContext`) are generated. Run `pnpm exec next typegen` if `tsc` complains about them.
- **Tailwind v4 + shadcn/ui** (`radix-nova` style, `rtl: true` in `components.json`). Add components with `pnpm dlx shadcn@latest add <name>`.
- **Supabase**: Postgres, Auth (email + password), RLS, Realtime. `@supabase/ssr` clients live in `src/lib/supabase/`.
- **next-intl**: Arabic (default, RTL) + English. The locale comes from the `NEXT_LOCALE` cookie, with no URL prefix.
- **zod** for validation; forms are Server Actions + `useActionState`.
- **PWA**: `src/app/manifest.ts`, `public/sw.js` (install only, no caching), icons from `src/app/icons/[size]/route.tsx`.
- **Tests**: pgTAP (`supabase/tests/`) for the database, Vitest (`tests/unit/`) for TS helpers.
- **pnpm** only.

## Commands

```bash
pnpm dev                 # Next dev server on :3000
pnpm build               # production build (also type-checks)
pnpm typecheck && pnpm lint
pnpm test                # Vitest unit tests
pnpm exec supabase start # local Supabase (needs Docker Desktop running)
pnpm db:reset            # re-apply all migrations + supabase/seed.sql
pnpm test:db             # pgTAP suite (RLS, tenancy, ledger, onboarding)
pnpm db:types            # regenerate src/types/database.ts after any migration
```

If `docker` isn't on PATH in a non-login shell, prefix commands with
`PATH="$PATH:/Applications/Docker.app/Contents/Resources/bin"`.

## Non-negotiable rules

1. **Multi-tenant from day one.** Every business table has `org_id`; branch-level tables also have `store_id`.
2. **RLS on every table.** No table is left open. `00_rls_coverage.test.sql` fails if a table lacks RLS, forced RLS, or a policy, or isn't covered by the isolation tests. A new tenant table must be added to `tests.tenant_tables()` in `supabase/tests/fixtures/tenants.psql`.
3. **Tenant integrity via composite FKs.** Children reference `(parent_id, org_id)` or `(parent_id, store_id)`, never a bare id. Even a service-role bug can't attach an org B row to org A.
4. **Money = `bigint` piasters** (1 EGP = 100). **Weight = integer grams.** Never use floats for money. Use `src/lib/money.ts` / `src/lib/weight.ts` at the edges.
5. **One quantity column.** `quantity` / `qty_delta` is pieces for `sell_by='unit'` and grams for `sell_by='weight'`. `sell_by` and prices are snapshotted on `order_items`.
6. **Weight pricing:** `line_total = round_half_up(grams × price_per_kg / 1000)`. The TS helper `weightLineTotal` and the future SQL must agree.
7. **Orders carry a client-generated `client_uuid` (unique)** for idempotent offline sync. Receipt numbers are generated on the device as `{STORE}-{REGISTER}-{seq}`, unique per store. Shifts, payments, returns and manual stock movements also have `client_uuid`.
8. **Inventory is a ledger.** `inventory_movements` is the append-only source of truth. `inventory_levels` is a cache written only by the `apply_inventory_movement` trigger. Negative stock is allowed (never block a sale).
9. **Never hard-delete sales data.** `prevent_delete` triggers protect orders, order_items, payments, returns, return_items, shifts, inventory_movements and audit_log. Use status fields (`voided`, `is_active`). Ledgers (`inventory_movements`, `audit_log`) also reject UPDATE.
10. **Identity columns are immutable.** The `protect_identity_columns` trigger rejects any UPDATE that changes `org_id`, `store_id`, `user_id`, `member_id`, `created_by`, `opened_by`, `client_uuid`, `order_id`, `return_id` or `order_item_id`, for every role. Rows never move between tenants or branches.
11. **Direct writes are deliberately narrow.** Members can't be inserted from the app until the invite flow ships (Phase 5). Cashiers can only insert `open` orders, and add lines or sale payments only to their own open orders. They can only close their own open shift, and never set opening or expected cash (`guard_shift_update`). Anything more goes through security-definer RPCs.
12. **Audit:** `audit_row_change` trigger logs config tables fully and orders/payments on UPDATE.
13. Authorization lives in the database (RLS + security-definer RPCs). UI checks only hide things. Server Actions re-check the session.

## Roles & access

| Role | Scope |
|---|---|
| `owner` | everything in their org and every branch; manages member roles and status, branch access, stores |
| `manager` | only branches listed in `member_stores`; catalog, stock (non-sale movements), returns, registers, branch settings |
| `cashier` | only branches listed in `member_stores`; read catalog, create orders/items/sale payments, open/close own shift, add customers |
| super admin | rows in `platform_admins`, managed with SQL only. **Reads** every org; **writes** only `plans` and `subscriptions` |

RLS helpers live in the non-exposed `private` schema (security definer, `search_path=''`):
`is_super_admin()`, `is_org_member(org)`, `has_role(org, variadic roles)`, `has_store_access(store)`,
`user_org_ids(roles[])`, `user_store_ids(roles[])`, `shares_org_with(user)`, `can_write_order(order)`.
Policies use `col in (select private.user_org_ids(...))` so the set is computed once per statement.
`anon` has no table privileges at all.

## Schema overview (`supabase/migrations/`)

| Migration | Tables / objects |
|---|---|
| `…0001_foundation` | `private` schema, enums, `set_updated_at`, `prevent_delete`, `prevent_update` |
| `…0002_tenancy` | `profiles`, `platform_admins`, `organizations`, `org_members`, `stores`, `member_stores`, `registers`, RLS helpers, last-owner guard |
| `…0003_catalog` | `categories` (tree), `products` (`tax_rate_bp`), `product_variants` (`sell_by`, `price`, `price_per_kg`, `cost`, `sku`, `barcode`, `scale_plu`) |
| `…0004_inventory` | `inventory_movements` (ledger), `inventory_levels` (cache) + trigger |
| `…0005_sales` | `customers`, `shifts` (one open per register, generated `cash_difference`), `orders`, `order_items`, `returns`, `return_items`, `payments` (`kind` sale/refund, split tender) |
| `…0006_billing` | `plans` (`starter` default, `pro`; placeholder prices), `subscriptions` (one per org) |
| `…0007_audit` | `audit_log` + triggers |
| `…0008_rls` | enable + force RLS, every policy, revoke `anon` |
| `…0009_onboarding` | `handle_new_user` (profile on signup), `public.create_organization(...)` RPC |
| `…0010_hardening` | identity-column immutability, narrower order/shift/payment/member policies, race-free onboarding, `private.can_write_order` |

Notes:
- `order_items` and `return_items` carry `store_id` too (beyond the original plan) so branch RLS is a direct column check and offline sync can filter by branch.
- VAT: `products.tax_rate_bp` (basis points, default 0), `organizations.prices_include_tax`, and tax columns on orders/lines. Unused until a shop enables tax (ETA is Phase 9).
- Never edit an applied migration. Add a new timestamped file, run `pnpm db:reset && pnpm test:db && pnpm db:types`.

## Onboarding flow

`/signup` → (profile created by trigger) → `/onboarding` → `create_organization` RPC atomically creates
org + owner membership + store `MAIN` + register `R1` + `trialing` subscription on the default plan
(`trial_ends_at = now() + 14 days`) → `/`. One org per owner for now.
`src/proxy.ts` refreshes the session and redirects signed-out users to `/login`.
`requireAppContext()` in `src/lib/auth.ts` (the data access layer) redirects users with no org to `/onboarding`.

## Folder structure

```
src/
  app/                 routes only (thin): (auth)/login, (auth)/signup, auth/callback,
                       (onboarding)/onboarding, (app)/ (guarded shell), manifest.ts, icons/
  features/<area>/     vertical slices: actions.ts (Server Actions), schemas.ts (zod), components/
  components/ui/       shadcn (generated, avoid hand edits)
  components/layout/   app shell pieces (locale switcher, centered card)
  lib/                 auth.ts (DAL), supabase/{server,client,proxy}.ts, money.ts, weight.ts, form-state.ts
  i18n/                config, request config, setLocale action, next-intl type augmentation
  messages/            ar.json (source of truth for keys), en.json
  types/database.ts    generated, do not edit
  proxy.ts
supabase/
  migrations/  seed.sql  tests/ (pgTAP; shared fixtures in tests/fixtures/tenants.psql)
tests/unit/            Vitest
docs/phase1-plan.md    approved Phase 1 plan
```

## Conventions

- **RTL first:** use logical utilities only (`ms-*`, `me-*`, `ps-*`, `pe-*`, `start-*`, `text-start`), never `ml/mr/left/right`. Flip directional icons with `rtl:-scale-x-100`. Inputs for email/phone/codes get `dir="ltr"`.
- **Digits:** Western digits (0-9) everywhere, including the Arabic UI, messages and seed data. Format numbers/dates only through `formatNumber` / `formatDateTime` (`src/lib/format.ts`), `formatEgp`, `formatWeight`; they use `intlLocale()` (`ar-EG-u-nu-latn`). Never call `Intl.*` with a bare locale, and never use ICU `#` in messages: pass a pre-formatted string argument. `tests/unit/digits.test.ts` enforces this. Input parsing still accepts Arabic-Indic digits typed on an Arabic keyboard.
- **Text:** every user-facing string goes in both `messages/ar.json` and `messages/en.json`. Keys are type-checked against `ar.json`. Server Actions return translation **keys**, not text.
- **Names:** catalog entities have `name_ar` (required) and `name_en` (optional).
- **Data access:** server code uses `createClient()` from `@/lib/supabase/server` (user session, RLS applies). There is no service-role client in the app yet. Add one only for platform jobs, server-only, never imported by client code.
- **Mutations** that touch several tables go through one security-definer RPC (atomic), like `create_organization`. Phase 3's `complete_order` will follow the same pattern.
- **Tests:** every migration that adds a table or policy ships pgTAP coverage: cross-tenant isolation, roles, and in-org tampering (`07_tampering`). Run `pnpm test:db`. Check that a new test fails before the fix.
- Keep this file current when architecture or rules change.

## Local dev accounts (seed, local only)

The password for all of them is in `supabase/seed.sql`. `owner@demo.test` (owner, "محمصة النخبة"),
`cashier@demo.test` (cashier, Maadi branch), `owner-b@demo.test` (second org), `admin@demo.test` (super admin).

## Roadmap

- **Phase 1 (done):** scaffold, full schema, RLS + tests, auth + onboarding + trial, seed, this file.
- **Phase 2:** products & inventory management UI (incl. Excel import).
- **Phase 3:** POS sell screen: barcode search, cart, weight items (incl. scale-printed barcodes via `scale_plu`), discounts, payments, receipt printing (ESC/POS 80mm). `complete_order` RPC writes order + lines + payments + sale movements atomically.
- **Phase 4:** offline-first (IndexedDB/Dexie) + sync using `client_uuid`s.
- **Phase 5:** shifts, returns, permissions/approvals (incl. member invitations).
- **Phase 6:** reports & dashboard.
- **Phase 7:** subscription billing (Paymob) + super_admin panel; enforce `plans.limits`.
- **Phase 8:** Footed accounting integration.
- **Phase 9:** Egyptian Tax Authority e-receipt (ETA) integration.

Do not build ahead of the current phase.
