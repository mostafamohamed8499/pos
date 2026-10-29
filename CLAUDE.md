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
11. **Direct writes are deliberately narrow.** Members can't be inserted from the app until the invite flow ships (Phase 5). **Orders, order lines and sale payments are written only by `complete_order` and are immutable through the API** (no insert or update policy for anyone; held carts live on the device; voids/returns will be RPCs). Cashiers can only close their own open shift, and never set opening or expected cash (`guard_shift_update`). Anything more goes through security-definer RPCs.
12. **Audit:** `audit_row_change` trigger logs config tables fully and orders/payments on UPDATE.
13. **Every manual stock change goes through `adjust_stock()`** (reasons `received`, `damaged`, `count`, `correction`). It locks the level row, so a count computes `counted − on_hand` safely, and it is idempotent on `client_uuid`. Never insert manual movements from app code.
14. Authorization lives in the database (RLS + security-definer RPCs). UI checks only hide things. Server Actions re-check the session.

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
| `…0012_pos` | Phase 3: `stores.scale_barcode` (label format), `organizations.max_cashier_discount_bp`, `orders.receipt_seq` / `order_discount_amount` / `discount_approved_by`, `order_items.order_discount_share` / `price_source` / `scale_barcode`, `register_counters`, `member_pins` (hash never readable), `discount_approvals`; RPCs `complete_order`, `open_shift`, `pos_variants`, `pos_find_code`, `pos_approvers`, `request_discount_approval`, `set_my_pin`; pricing in `private.price_order` |
| `…0014_pos_tills` | Before merge: `import_products` saves `scale_plu` (empty keeps it), `private.check_approver_pin` (one throttled PIN check for every approval), `approve_held_order` (manager PIN to resume another user's held order, logged as `held_order.resume`) |
| `…0013_pos_hardening` | Security review fixes: no UPDATE on orders/order_items/payments, bounded device `receipt_seq` + `private.receipt_number` (never truncated), `orders.request_hash` (replay must carry the same goods → else `replay_mismatch`), PIN backoff + per-cashier cap + `pin.failed` audit rows, `save_product` saves `scale_plu`, PLUs unique as numbers, new tables SELECT-only |
| `…0011_catalog_inventory` | Phase 2: `products.search_text` (Arabic-normalised, trigram), `products.image_path`, `product_variants.low_stock_threshold`, `org_barcode_counters` + EAN-13 auto-barcodes, `inventory_movements.reason_code` + `seq`, RPCs `adjust_stock`, `variant_movements`, `search_products`, `search_inventory`, `save_product`, `import_products`, `catalog_conflicts`, `reorder_categories`, storage bucket `product-images` |

Notes:
- `order_items` and `return_items` carry `store_id` too (beyond the original plan) so branch RLS is a direct column check and offline sync can filter by branch.
- VAT: `products.tax_rate_bp` (basis points, default 0), `organizations.prices_include_tax`, and tax columns on orders/lines. Unused until a shop enables tax (ETA is Phase 9).
- **Barcodes:** a variant saved without a barcode gets an internal EAN-13 `29` + 10-digit per-org sequence + check digit (`assign_variant_barcode`). Prefixes `20`–`28` are reserved for scale-printed labels (Phase 3). User barcodes are kept; 13-digit numeric ones must have a valid check digit.
- **Unit ↔ weight is fixed** once a variant has stock history (`private.assert_sell_by_unchanged`, used by `save_product` and `import_products`): 12 pieces must never turn into 12 g. Add a new variant instead.
- **Low stock:** `product_variants.low_stock_threshold` (pieces or grams), one value per variant applied in every branch. Status: `on_hand <= 0` → out, `<= threshold` → low.
- **Sales (`complete_order(p_order jsonb)`):** one self-contained JSON payload (Phase 4 queues it unchanged). Idempotent on `client_uuid` (advisory lock + lookup; a retry returns the first result with `replayed: true`, consumes no receipt number and needs no new approval). A replay whose goods (lines, order discount, customer) differ from the stored `request_hash` is refused with `replay_mismatch` (the client shows the earlier receipt and re-keys the cart). Errors without a server answer are the only ones shown as "network" (safe to retry). Prices, names and costs come from the catalog; a device `unit_price` that differs → `price_changed`, and `expected_total` must equal the server total. Errors carry a `hint` key mapped to `pos.errors.*`. Stock rows are locked in variant order (no deadlocks). Timing: `supabase/scripts/perf-complete-order.sql`, retry race: `supabase/scripts/concurrency-complete-order.sh`.
- **Pricing:** line discount (percent in basis points, or piasters), then the order discount on Σ nets, split across lines by largest remainder (ties → earlier line) and stored as `order_discount_share`; tax per line (included or added). `private.price_order` and `src/lib/pricing.ts` must stay identical: both test files share the same vectors.
- **Receipt numbers:** `{STORE}-{REGISTER}-{seq:6}` from a per-register counter (`register_counters`), assigned by `complete_order`. A payload may carry `receipt_seq` (Phase 4 devices), at most 10,000 ahead of the counter; the counter then jumps to the highest seq.
- **Scale labels:** EAN-13 `{prefix}{PLU}{value}{check}` per store (`prefixes` 2–28 but never 29, `plu_length` 4–6, `value` = grams or piasters, 4–6 value digits). Parsed by `private.parse_scale_barcode` and `src/lib/scale-barcode.ts` (keep identical). An exact barcode/SKU match always wins over label parsing. PLUs are set in the product form or the import/export `scale_plu` column (weight variants only, stored without leading zeros, unique per org as numbers; an empty import cell keeps the current PLU). Weight labels are the recommended default. Price labels charge the printed price; grams are derived (`round(price × 1000 / ppk)`), so a stale label price can't be detected.
- **Discount approvals:** a cashier whose discounts exceed `max_cashier_discount_bp` of the subtotal needs a one-time approval (`request_discount_approval`: approver = active owner/manager with branch access + bcrypt PIN; every 5th wrong PIN locks it 15 min, doubling up to 24 h (only a correct PIN or `set_my_pin` resets); a cashier with 10 wrong PINs in an hour is refused; failures are audited as `pin.failed`; approval is bound to the cart's `client_uuid`, the requester, an amount, and expires in 10 min).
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
                       pos/ (sell screen: cart reducer, payments, scanner, api, receipt/, components/),
                       catalog/ (categories, products, variant-rules.ts shared with import),
                       inventory/ (adjust, history), import-export/ (columns, parse, validate, export),
                       app-shell/ (store switcher)
  components/ui/       shadcn (generated, avoid hand edits)
  components/layout/   app shell pieces (sidebar, store switcher, locale switcher, centered card)
  components/data/     list building blocks: URL-param filters, debounced search, pagination, stock badge
  lib/                 auth.ts (DAL), supabase/{server,client,proxy}.ts, money.ts, weight.ts, quantity.ts,
                       barcode.ts, numbers.ts, format.ts, search-normalize.ts, form-state.ts, action-result.ts,
                       pricing.ts, scale-barcode.ts, phone.ts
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
- **Mutations** that touch several tables go through one RPC (atomic), like `create_organization`, `save_product`, `import_products`, `complete_order`.
- **Server Actions** return `ActionResult` (`src/lib/action-result.ts`): `{ ok: true, data }` or `{ ok: false, error, fieldErrors }`, with translation keys. They re-validate everything the browser validated and call `requireEditor()` for writes.
- **Lists** keep filters in the URL (`?q=&category=&stock=&status=&page=`) via `useUrlParams`, and render on the server through `search_products` / `search_inventory` (50 per page).
- **Search performance:** search functions are plpgsql so the pattern is computed once. SQL helpers with `set search_path` are never inlined, so don't call them per row in hot queries. Build per-row JSON only for the returned page. Target < 100 ms at 10,000 variants; check with `supabase/scripts/perf-search.sql`.
- **Arabic search:** `private.normalize_search()` (SQL) and `normalizeSearch()` (`src/lib/search-normalize.ts`) must stay identical.
- **Import/export:** one column list (`src/features/import-export/columns.ts`) drives the template, the parser and the export, so export → edit → import round-trips. Files are parsed in the browser. The server re-validates (`validateRows`) and checks the DB, and commit is all-or-nothing and refused while any row has an error. Existing variants are matched by SKU, else by barcode. The `stock` column only applies to new variants (negative values are accepted on update rows, since exports contain them). `active` is per variant and never archives a whole product. CSV exports escape formula-like cells (`CSV_FORMULA`) but leave negative numbers plain. The products export includes costs, so it is owners/managers only.
- **Sell screen** (`/sell`, route group `(pos)`, no sidebar): rendered in the browser only (`sell-screen-loader`), because carts live in localStorage (`features/pos/parked.ts`).
  - **Shared till:** the open cart belongs to the signed-in user (`pos:v2:cart:{register}:{user}`); held orders are per register and keep their `owner`. Signing out from the POS parks the open cart; on load, carts other users left open are parked under them, so the next cashier always starts empty. Only the owner resumes or discards a held order directly; anyone else resumes it only after `approve_held_order` (manager PIN, audited), and it then becomes theirs. A cart is never paid by anyone but its owner. Held carts are device-local, so the database records the approval, not the ownership.
  - **One tab per register:** `register-lock.ts` holds the Web Lock `pos-register:{id}` while a tab sells (`till-guard.tsx`). A second tab shows "already open in another tab" and waits in the lock queue (it becomes active by itself when the other tab closes); "use here instead" steals the lock and the first tab shows "moved to another tab". Browsers without Web Locks aren't guarded. The register is a device cookie (`pos_register`, set on `/sell/setup`). Catalog reads and `complete_order` are called from the browser client (`features/pos/api.ts`); Server Actions run one at a time, too slow for scanning. The scanner is a keyboard wedge detected by key timing (`features/pos/scanner.ts`). Receipts are built from the saved order (`receipt-data.ts`, printer-independent) and printed through `ReceiptPrinter` (browser print to an 80 mm named page today; ESC/POS + drawer kick later).
- **Images:** public bucket `product-images`, path `{org_id}/{product_id}/{uuid}.webp`, resized to 800 px WebP in the browser, uploaded with the user's session. New products get a client-chosen id so the image can be uploaded before the first save.
- **shadcn edits:** `dialog`, `sheet` and `sidebar` were adjusted so their screen-reader labels are translated. Keep that when re-adding components.
- **Tests:** every migration that adds a table or policy ships pgTAP coverage: cross-tenant isolation, roles, and in-org tampering (`07_tampering`). Run `pnpm test:db`. Check that a new test fails before the fix.
- Keep this file current when architecture or rules change.

## Git workflow

- **One branch per phase**, named `phase-N-<topic>` (e.g. `phase-3-sell-screen`), cut from an up-to-date `main`.
- Work and commit on the phase branch. When the phase is done (all checks green: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:db && pnpm build`, browser run-through, independent review), merge it into `main` and push `main` to `origin` (private GitHub repo).
- Never commit directly to `main`.

## Local dev accounts (seed, local only)

The password for all of them is in `supabase/seed.sql`. `owner@demo.test` (owner, "محمصة النخبة", discount approval PIN `2580`),
`cashier@demo.test` (cashier, Maadi branch), `owner-b@demo.test` (second org), `admin@demo.test` (super admin).

## Roadmap

- **Phase 1 (done):** scaffold, full schema, RLS + tests, auth + onboarding + trial, seed, this file.
- **Phase 2 (done):** categories, products + variants + images, per-branch inventory with adjustments/history/low stock, Excel/CSV import + export, search at 10k+ variants. Plan: `docs/phase2-plan.md`.
- **Phase 3 (done):** POS sell screen: register setup, basic shift open, barcode/scale-label scanning, cart with weight items, line + order discounts with manager-PIN approval, held orders, customers, split payments, 80 mm receipts (browser print; ESC/POS + drawer kick later), keyboard shortcuts. `complete_order` writes order + lines + payments + sale movements atomically. Plan: `docs/phase3-plan.md`.
- **Phase 4:** offline-first (IndexedDB/Dexie) + sync using `client_uuid`s.
- **Phase 5:** shifts, returns, permissions/approvals (incl. member invitations).
- **Phase 6:** reports & dashboard.
- **Phase 7:** subscription billing (Paymob) + super_admin panel; enforce `plans.limits`.
- **Phase 8:** Footed accounting integration.
- **Phase 9:** Egyptian Tax Authority e-receipt (ETA) integration.

Do not build ahead of the current phase.
