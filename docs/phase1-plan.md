# Phase 1 Plan — Foundation (for approval)

Status: **Approved and implemented (2026-10-27).** Deviations from this draft, all recorded in `CLAUDE.md`:
- Next.js 16: `src/proxy.ts` instead of `middleware.ts`; Cache Components turned off.
- `order_items` / `return_items` also carry `store_id` (direct branch RLS + offline sync filtering).
- Forms use Server Actions + `useActionState` + zod (no react-hook-form). No service-role client yet. PWA uses a hand-written `public/sw.js` instead of Serwist.
- Plans `starter`/`pro` are inserted by migration 0006 (needed in every environment), not only by the seed.

Decisions (2026-10-27): local Supabase (Docker + CLI) · per-branch access for managers/cashiers · VAT fields now, default 0% · email + password auth.

Phase 1 delivers: project scaffold, full DB schema, RLS + helper functions, RLS isolation tests,
auth + onboarding (org → store → 14-day trial), seed data, and the repo `CLAUDE.md`.
Nothing from Phase 2+ (no product UI, no sell screen, no offline sync, no billing).

---

## 1. Stack & key library choices

| Concern | Choice | Why |
|---|---|---|
| Framework | Next.js (latest stable, App Router) + TypeScript strict | as specified |
| Styling | Tailwind v4 + shadcn/ui | as specified; shadcn supports RTL |
| RTL | `<html lang dir>` set from locale; **logical utilities only** (`ms-*`, `me-*`, `ps-*`, `text-start`) — never `ml/mr/left/right` | one codebase works in both directions |
| i18n | `next-intl`, **cookie-based locale, no URL prefix**, default `ar` | it's an app behind login, not SEO pages; keeps URLs clean |
| Fonts | IBM Plex Sans Arabic (AR) + Inter (EN) via `next/font` | good Arabic numerals/legibility on receipts & screens |
| Supabase | `@supabase/ssr` (server/browser clients) + generated `Database` types | official SSR pattern |
| Forms/validation | `react-hook-form` + `zod` | zod schemas reused server-side in server actions |
| PWA | Web manifest + icons + minimal service worker (Serwist) — install only, **no offline caching yet** | installable now; offline logic is Phase 4 |
| Package manager | pnpm | installed (v12) |
| Unit tests | Vitest (money/weight helpers) | |
| DB tests | pgTAP via `supabase test db` | standard for RLS tests |

## 2. Data conventions (apply to every table)

- **PK**: `id uuid default gen_random_uuid()` (clients may also supply their own UUID → offline-friendly).
- **Tenancy**: every business table has `org_id uuid not null`; branch tables also `store_id uuid not null`.
- **Tenant integrity enforced by composite FKs**: child tables reference `(parent_id, org_id)` → parent `(id, org_id)`, and `(store_id, org_id)` → `stores(id, org_id)`. It is *physically impossible* to attach an org-B row to an org-A order, even with a bug or a service-role call.
- **Money**: `bigint` piasters (1 EGP = 100). Column suffix-free names (`price`, `total`) but always piasters. `check (x >= 0)` where applicable.
- **Weight**: `integer`/`bigint` grams.
- **Quantity**: one `bigint` "base quantity" per line/movement: **units** for `sell_by='unit'`, **grams** for `sell_by='weight'`. `sell_by` is snapshotted on order lines so history never changes meaning.
- **Weight pricing**: `line_total = round_half_up(grams × price_per_kg / 1000)` piasters. Same function in SQL and TS, unit-tested.
- **Timestamps**: `created_at`, `updated_at timestamptz` + shared `set_updated_at()` trigger. Offline-created rows also carry `client_created_at`.
- **Bilingual names**: `name_ar text not null`, `name_en text null` on catalog entities.
- **No hard deletes on sales data**: no DELETE policies + a `prevent_delete()` trigger on orders, order_items, payments, returns, return_items, shifts, inventory_movements, audit_log. Use `status` / `is_active`.
- **Ledger rows are immutable**: `inventory_movements` and `audit_log` reject UPDATE via trigger.
- Enums as Postgres enums (`sell_by`, `org_role`, `payment_method`, …).

## 3. Schema

Legend: 🔑 PK · 🔗 FK · ⚡ unique · 🧮 check

### Platform / identity

**profiles** (1:1 with `auth.users`, auto-created by trigger on signup) — *added, not in your list; needed for name/locale*
- 🔑 `id` = `auth.users.id` · `full_name` · `phone` · `preferred_locale` (`ar`|`en`, default `ar`) · timestamps

**platform_admins** — *added; source of truth for super_admin*
- 🔑 `user_id` → auth.users · `created_at`
- Only manageable via SQL/service role. Not a JWT claim, so revoking is instant.

### Tenancy

**organizations**
- `id` · `name` · ⚡`slug` · `default_locale` (`ar`) · `currency` (`EGP`, 🧮 fixed for now) · `timezone` (`Africa/Cairo`) · `prices_include_tax bool default true` · `settings jsonb` · `created_by` · timestamps

**org_members**
- `id` · 🔗`org_id` · 🔗`user_id` · `role org_role` (`owner`|`manager`|`cashier`) · `status` (`active`|`disabled`) · timestamps
- ⚡`(org_id, user_id)` · trigger: an org can never lose its last active owner.

**member_stores** (branch access for managers/cashiers) — *added per decision*
- 🔑`(member_id, store_id)` · `org_id` · `created_at` · composite FKs keep member and store in the same org.
- Owners implicitly access every branch; managers/cashiers access only branches listed here.

**stores** (branches)
- `id` · 🔗`org_id` · `name` · `code` (short, e.g. `MAADI`) · `address` · `phone` · `receipt_header` · `receipt_footer` · `is_active` · timestamps
- ⚡`(org_id, code)` · ⚡`(id, org_id)` (target for composite FKs)

**registers** (devices / tills)
- `id` · `org_id` · 🔗`(store_id, org_id)` · `name` · `code` (e.g. `R1`, used in receipt numbers) · `device_id` · `last_seen_at` · `is_active` · timestamps
- ⚡`(store_id, code)`

### Catalog (org-level, shared by all branches)

**categories**
- `id` · `org_id` · 🔗`parent_id` (self, nullable) · `name_ar` · `name_en` · `sort_order` · `is_active` · timestamps

**products**
- `id` · `org_id` · 🔗`(category_id, org_id)` nullable · `name_ar` · `name_en` · `description` · `image_url` · `tax_rate_bp int default 0` (basis points; 1400 = 14%) · `is_active` · timestamps

**product_variants** (every product has ≥1 variant; a simple product = 1 default variant)
- `id` · `org_id` · 🔗`(product_id, org_id)` · `name_ar` / `name_en` (nullable, e.g. "250g pack", "Dark roast")
- `sell_by` (`unit`|`weight`)
- `price` (piasters per unit) · `price_per_kg` (piasters per kg) · `cost` (piasters per unit, or per kg if weight)
- 🧮 `sell_by='unit' ⇒ price not null` · `sell_by='weight' ⇒ price_per_kg not null`
- `sku` · `barcode` · `scale_plu` (PLU code for scale-printed barcodes, used in Phase 3)
- `track_inventory bool default true` · `is_active` · `sort_order` · timestamps
- ⚡`(org_id, sku)` and ⚡`(org_id, barcode)` partial (where not null)

### Inventory (ledger)

**inventory_movements** — **source of truth, append-only**
- `id` · `org_id` · `(store_id, org_id)` · `(variant_id, org_id)`
- `qty_delta bigint` 🧮≠0 (units or grams) · `type` (`opening`|`purchase`|`sale`|`return`|`adjustment`|`waste`|`transfer_in`|`transfer_out`)
- `unit_cost` (piasters, nullable) · `order_id` / `return_id` (nullable refs) · `reason` · ⚡`client_uuid` (nullable, idempotent sync) · `created_by` · `created_at`
- Index `(store_id, variant_id, created_at)`.

**inventory_levels** — cached balance, **written only by trigger**
- 🔑`(store_id, variant_id)` · `org_id` · `on_hand bigint` · `updated_at`
- AFTER INSERT trigger on movements upserts `on_hand += qty_delta`. Negative stock **allowed** (POS must never block a sale); flagged in reports later.

### Customers

**customers** (org-level)
- `id` · `org_id` · `name` · `phone` · `email` · `notes` · `is_active` · timestamps
- ⚡`(org_id, phone)` partial · trigram index on name/phone for search later.

### Sales

**shifts**
- `id` · `org_id` · `(store_id, org_id)` · `(register_id, org_id)` · ⚡`client_uuid`
- `opened_by` · `opened_at` · `opening_cash` · `closed_by` · `closed_at` · `expected_cash` · `counted_cash` · `cash_difference` (generated = counted − expected) · `status` (`open`|`closed`) · `notes` · timestamps
- ⚡ partial unique: one `open` shift per register.

**orders**
- `id` · `org_id` · `(store_id, org_id)` · `register_id` · `shift_id` · `customer_id` (nullable)
- ⚡`client_uuid uuid not null` — the offline idempotency key
- `receipt_number text` — scheme `{STORE}-{REGISTER}-{seq}` generated **on the device** so it works offline; ⚡`(store_id, receipt_number)`
- `status` (`open` = parked | `completed` | `voided`)
- `subtotal` · `discount_total` · `tax_total` · `total` · `paid_total` · `change_due` · `returned_total` (cached)
- `note` · `created_by` · `client_created_at` · `completed_at` · `voided_at` · `voided_by` · `void_reason` · timestamps
- 🧮 totals ≥ 0; `total = subtotal − discount_total + (tax if not inclusive)` enforced in the Phase 3 RPC, not a check.

**order_items**
- `id` · `org_id` · `(order_id, org_id)` · `variant_id`
- Snapshots: `name_ar` · `name_en` · `sku` · `sell_by` · `unit_price` (per unit or per kg) · `unit_cost` · `tax_rate_bp`
- `quantity bigint` 🧮>0 (units or grams) · `discount_amount` · `tax_amount` · `line_total`
- `sort_order` · `created_at`

**payments** (supports split tender; refunds are payments with `kind='refund'`)
- `id` · `org_id` · `store_id` · `shift_id` · ⚡`client_uuid`
- `kind` (`sale`|`refund`) · `order_id` / `return_id` 🧮 exactly one, matching `kind`
- `method` (`cash`|`card`|`instapay`|`wallet`|`other`) · `amount` 🧮>0 · `tendered_amount` · `change_amount` (cash) · `reference` (card/InstaPay ref)
- `status` (`completed`|`voided`) · `created_by` · `created_at`

**returns**
- `id` · `org_id` · `(store_id, org_id)` · `register_id` · `shift_id` · `(order_id, org_id)` · ⚡`client_uuid`
- `status` (`completed`|`voided`) · `reason` · `subtotal` · `tax_total` · `total` · `created_by` · `approved_by` · timestamps

**return_items**
- `id` · `org_id` · `(return_id, org_id)` · `(order_item_id, org_id)` · `variant_id` · `quantity` 🧮>0 · `amount` · `restock bool` · `created_at`

### Billing

**plans** (platform-level, no org_id)
- `id` · ⚡`code` (`starter`, `pro`) · `name_ar` · `name_en` · `price_monthly` (piasters) · `trial_days default 14` · `limits jsonb` (`max_stores`, `max_registers`, `max_products`, `max_users`) · `is_active` · `sort_order` · timestamps

**subscriptions** (one current row per org; history via audit_log)
- `id` · ⚡`org_id` · 🔗`plan_id` · `status` (`trialing`|`active`|`past_due`|`canceled`) · `trial_ends_at` · `current_period_start` · `current_period_end` · `cancel_at` · `canceled_at` · `provider` · `provider_customer_ref` · `provider_subscription_ref` (Paymob, Phase 7) · timestamps

### Audit

**audit_log** (append-only)
- `id bigint identity` · `org_id` (nullable for platform events) · `actor_id` · `action` (`insert`|`update`|`delete`|custom like `order.void`) · `entity` · `entity_id` · `old_data jsonb` · `new_data jsonb` · `created_at`
- Generic trigger attached to: organizations, org_members, stores, registers, products, product_variants, orders (UPDATE), payments (UPDATE), returns, shifts, subscriptions, plans.
- Index `(org_id, created_at desc)`, `(entity, entity_id)`.

### Entity relationships (summary)

```
organizations ─┬─< org_members >── auth.users ──1:1── profiles
               ├─< stores ─┬─< registers ─< shifts
               │           ├─< inventory_levels >── product_variants
               │           └─< orders ─┬─< order_items >── product_variants
               │                       ├─< payments
               │                       └─< returns ─< return_items
               ├─< categories ─< products ─< product_variants ─< inventory_movements
               ├─< customers ─< orders
               ├── subscriptions >── plans
               └─< audit_log
```

## 4. RLS design

**Helper functions** live in a non-exposed `private` schema, `security definer`, `stable`, `set search_path = ''`, and call `(select auth.uid())` so Postgres caches it per statement:

- `private.is_super_admin() → bool`
- `private.is_org_member(org_id) → bool` (active membership)
- `private.has_role(org_id, variadic org_role[]) → bool` — e.g. `has_role(org_id, 'owner','manager')`
- `private.user_org_ids() → setof uuid` (for fast `org_id in (...)` filters)
- `private.has_store_access(store_id) → bool` — owner of the store's org, or listed in `member_stores`

**Branch scoping:** wherever the table below says "member" for a table that has `store_id` (registers, inventory_levels, inventory_movements, shifts, orders, order_items, payments, returns, return_items), it means **member with access to that branch** (`has_store_access`). Org-level tables (catalog, customers) stay org-wide. Managers manage only their branches; owners manage everything.

**RLS is enabled (and FORCED) on every table**; a pgTAP test fails the build if any `public` table lacks RLS or policies.

| Table | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| profiles | self, co-members, SA | trigger only | self | — |
| platform_admins | self, SA | — | — | — |
| organizations | member, SA | via `create_organization` RPC only | owner | — |
| org_members | member, SA | owner | owner | owner (not last owner) |
| stores | member, SA | owner (via RPC/plan limits) | owner, manager | — |
| registers | member, SA | owner, manager | owner, manager | — |
| categories / products / product_variants | member, SA | owner, manager | owner, manager | — (deactivate) |
| inventory_levels | member, SA | — (trigger) | — (trigger) | — |
| inventory_movements | member, SA | owner, manager | — | — |
| customers | member, SA | any member | any member | — |
| shifts | member, SA | member (`opened_by = me`) | opener or owner/manager | — |
| orders / order_items / payments | member, SA | any member | owner, manager* | — |
| returns / return_items | member, SA | owner, manager | owner, manager | — |
| plans | any authenticated (active), SA all | SA | SA | — |
| subscriptions | member, SA | RPC/SA | SA | — |
| audit_log | owner, manager, SA | trigger only | — | — |

SA = super_admin. *Cashier-level edits (completing a parked order, voids with approval) come through security-definer RPCs in Phase 3/5, not broad UPDATE grants. Super admin is **read-all**, and writes only platform tables (plans, subscriptions) — no accidental edits of a shop's sales.

**Tests (pgTAP, `supabase/tests/`)**
1. `00_rls_coverage` — every public table has RLS enabled + forced and ≥1 policy.
2. `01_tenant_isolation` — two orgs, users A and B; for **every** table: B cannot SELECT A's rows, cannot INSERT a row with A's `org_id`, cannot UPDATE/DELETE A's rows (asserts 0 rows affected / RLS error).
3. `02_composite_fk` — cannot attach an order_item of org B to an order of org A even as service role.
4. `03_roles` — cashier can sell & add customers but can't edit products, stores, members, or returns.
5. `04_super_admin` — reads all orgs, cannot write orders.
6. `05_onboarding` — RPC creates org + owner + store + register + trialing subscription, `trial_ends_at ≈ now()+14d`.
7. `06_inventory` — movements update levels; movements immutable; sales tables reject DELETE.
8. Vitest: money & weight helpers (rounding, grams×price_per_kg).

## 5. Auth & onboarding flow

1. `/signup` — email + password (Supabase Auth). Trigger creates `profiles` row.
2. `/login`, `/auth/callback` (email confirmation / magic-link exchange), sign-out.
3. Middleware/proxy refreshes the session; route guard:
   - not signed in → `/login`
   - signed in, no membership → `/onboarding`
   - otherwise → `/` (placeholder dashboard showing org, store, trial days left)
4. `/onboarding` — one form: business name, first store/branch name (+ optional phone/address), preferred language.
5. Server action calls **one atomic RPC** `public.create_organization(org_name, store_name, …)` (security definer) that creates: organization, owner membership, store, default register `R1`, (owners need no `member_stores` row), subscription `trialing` on the default plan with `trial_ends_at = now() + 14 days`. Fails cleanly if the user already owns an org (one org per signup for now).
6. Active org/store stored in a cookie (multi-org users can switch later).

## 6. Seed (`supabase/seed.sql`, local only)

- Plans: `starter`, `pro` (placeholder prices).
- Demo owner `owner@demo.test` + demo cashier `cashier@demo.test` (password in `.env.example`/README, local only).
- Org "محمصة النخبة / Al-Nokhba Roastery", store "فرع المعادي" (`MAADI`), register `R1`, trialing subscription.
- Categories: مكسرات (Nuts), توابل (Spices), بن (Coffee), حلويات (Sweets), مشروبات (Drinks).
- By weight: لوز محمص, كاجو, فستق, كمون, فلفل أسود, بن برازيلي محوج (two variants: فاتح/غامق), ملبن.
- By unit: مياه معدنية 600مل, علبة شوكولاتة, بن مطحون عبوة 250 جم (unit-priced pack).
- Opening stock via `inventory_movements` (type `opening`) → levels populated by trigger.
- Second org "Org B" with its own data, so you can eyeball isolation manually.

## 7. Folder structure

```
POS/
├─ CLAUDE.md                     # architecture, rules, schema overview, conventions, roadmap
├─ README.md                     # setup & commands
├─ .env.example
├─ docs/
│  └─ phase1-plan.md             # this file
├─ public/
│  └─ icons/                     # PWA icons
├─ src/
│  ├─ app/
│  │  ├─ layout.tsx              # <html lang dir>, fonts, providers
│  │  ├─ manifest.ts             # PWA manifest
│  │  ├─ globals.css
│  │  ├─ (auth)/
│  │  │  ├─ login/page.tsx
│  │  │  ├─ signup/page.tsx
│  │  │  └─ auth/callback/route.ts
│  │  ├─ (onboarding)/onboarding/page.tsx
│  │  └─ (app)/
│  │     ├─ layout.tsx           # guard + shell (sidebar/topbar, locale switcher)
│  │     └─ page.tsx             # placeholder home
│  ├─ components/
│  │  ├─ ui/                     # shadcn (generated)
│  │  └─ layout/                 # app shell, locale switcher
│  ├─ features/                  # vertical slices; Phase 2+ adds products/, pos/, ...
│  │  ├─ auth/                   # actions.ts, schemas.ts, components/
│  │  └─ onboarding/             # actions.ts, schemas.ts, components/
│  ├─ lib/
│  │  ├─ supabase/               # server.ts, client.ts, middleware.ts, admin.ts (service role, server-only)
│  │  ├─ money.ts                # piasters ⇄ EGP formatting (ar-EG / en-EG)
│  │  ├─ weight.ts               # grams helpers, weight line pricing
│  │  └─ utils.ts
│  ├─ i18n/                      # next-intl config + request.ts
│  ├─ messages/                  # ar.json, en.json
│  ├─ types/database.ts          # generated by `supabase gen types`
│  └─ middleware.ts              # (or proxy.ts on Next 16) session refresh + guards
├─ supabase/
│  ├─ config.toml
│  ├─ migrations/
│  │  ├─ 0001_foundation.sql      # extensions, private schema, enums, generic triggers
│  │  ├─ 0002_tenancy.sql         # profiles, platform_admins, organizations, org_members, stores, registers + helpers
│  │  ├─ 0003_catalog.sql         # categories, products, product_variants
│  │  ├─ 0004_inventory.sql       # movements, levels, ledger trigger
│  │  ├─ 0005_sales.sql           # customers, shifts, orders, order_items, payments, returns, return_items
│  │  ├─ 0006_billing.sql         # plans, subscriptions
│  │  ├─ 0007_audit.sql           # audit_log + triggers
│  │  ├─ 0008_rls.sql             # enable/force RLS + all policies
│  │  └─ 0009_onboarding.sql      # handle_new_user, create_organization RPC
│  ├─ seed.sql
│  └─ tests/                     # pgTAP: 00_rls_coverage … 06_inventory
└─ tests/unit/                   # vitest: money, weight
```

## 8. Build order after approval

1. Scaffold Next.js + Tailwind + shadcn + next-intl + RTL + PWA manifest; verify `pnpm build`.
2. `supabase init`, write migrations 0001–0009, `supabase db reset` after each.
3. pgTAP tests → `supabase test db` green.
4. Generate types; Supabase clients; auth pages; onboarding RPC + page; guards.
5. Seed; manual run-through in the browser (AR + EN, RTL check).
6. Write `CLAUDE.md` + README.
7. Independent review pass (code-reviewer / security-reviewer on RLS) before calling Phase 1 done.

## 9. Explicitly out of scope (Phase 2+)

Product/inventory UI, Excel import, sell screen, receipt printing, scale-barcode parsing, offline/IndexedDB sync, sale RPC (`complete_order`), shift/return UI, approvals, reports, Paymob, super-admin panel UI, Footed, ETA. Also deferred: per-branch price overrides, stock transfers UI, member invitations.
