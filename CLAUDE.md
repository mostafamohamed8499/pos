# [POS_NAME] — engineering guide

Multi-tenant SaaS point of sale for Egyptian retail shops, sold on monthly subscriptions.
First niche: shops that sell **by weight** (nuts, spices, coffee, sweets) as well as by unit.
Will later integrate with the accounting app **Footed**. Product name is still a placeholder.

@AGENTS.md

## Stack

- **Next.js 16 (App Router) + TypeScript (strict)**: read `node_modules/next/dist/docs/` before using a Next API. This version differs from older training data:
  - `src/proxy.ts` replaces `middleware.ts` (Node runtime, export named `proxy`).
  - **Cache Components is OFF** (`next.config.ts`). Every screen is per-user behind login, and the root layout reads the locale cookie to set `<html lang dir>`. The offline till doesn't need it: the service worker keeps the last `/sell` page and the till boots from IndexedDB.
  - Typed route helpers (`PageProps<"/login">`, `LayoutProps`, `RouteContext`) are generated. Run `pnpm exec next typegen` if `tsc` complains about them.
- **Tailwind v4 + shadcn/ui** (`radix-nova` style, `rtl: true` in `components.json`). Add components with `pnpm dlx shadcn@latest add <name>`.
- **Supabase**: Postgres, Auth (email + password), RLS, Realtime. `@supabase/ssr` clients live in `src/lib/supabase/`.
- **next-intl**: Arabic (default, RTL) + English. The locale comes from the `NEXT_LOCALE` cookie, with no URL prefix.
- **zod** for validation; forms are Server Actions + `useActionState`.
- **PWA**: `src/app/manifest.ts`, `public/sw.js` (caches `/sell`, `/sell/setup` network-first and `/_next/static` cache-first; never data), icons from `src/app/icons/[size]/route.tsx`. The worker registers in production only (`NEXT_PUBLIC_SW_DEV=1` in dev).
- **Dexie** (IndexedDB): the till's own database, one per register (`src/features/pos/offline/`).
- **Tests**: pgTAP (`supabase/tests/`) for the database, Vitest (`tests/unit/`, fake-indexeddb for the till) for TS, Playwright (`tests/e2e/`) for offline runs of the built app.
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
pnpm build && pnpm test:e2e   # Playwright offline tests (prod server on :3100, local Supabase + seed)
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
7. **Orders carry a client-generated `client_uuid` (unique)** for idempotent offline sync. Receipt numbers are generated on the device as `{STORE}-{REGISTER}-{seq}`: the device that holds the register (`claim_register`) owns its sequence. Shifts, payments, returns and manual stock movements also have `client_uuid`.
8. **Inventory is a ledger.** `inventory_movements` is the append-only source of truth. `inventory_levels` is a cache written only by the `apply_inventory_movement` trigger. Negative stock is allowed (never block a sale).
9. **Never hard-delete sales data.** `prevent_delete` triggers protect orders, order_items, payments, returns, return_items, shifts, inventory_movements and audit_log. Use status fields (`voided`, `is_active`). Ledgers (`inventory_movements`, `audit_log`) also reject UPDATE.
10. **Identity columns are immutable.** The `protect_identity_columns` trigger rejects any UPDATE that changes `org_id`, `store_id`, `user_id`, `member_id`, `created_by`, `opened_by`, `client_uuid`, `order_id`, `return_id` or `order_item_id`, for every role. Rows never move between tenants or branches.
11. **Direct writes are deliberately narrow.** Members and branch access (`org_members`, `member_stores`) are written only by the staff RPCs (`add_staff`, `update_staff`, `set_staff_status`, `accept_invitation`, `redeem_pairing_code`, `transfer_ownership`); owners have no direct UPDATE/DELETE. **Orders, order lines and sale payments are written only by `complete_order` and are immutable through the API** (no insert or update policy for anyone; voids/returns will be RPCs). **Held orders** are select-only too: `save_held_order` / `update_held_order` check the owner, and anyone else needs a signed owner/manager approval. **Shifts, returns, cash movements and drawer events** are written only by `open_shift` / `close_shift` / `approve_shift_variance`, `complete_return` / `complete_exchange`, `record_cash_movement` and `record_pos_events` (no insert/update policy for anyone; `guard_shift_update` stays as a backstop). Anything more goes through security-definer RPCs.
12. **Audit:** `audit_row_change` trigger logs config tables fully and orders/payments on UPDATE.
13. **Every manual stock change goes through `adjust_stock()`** (reasons `received`, `damaged`, `count`, `correction`). It locks the level row, so a count computes `counted − on_hand` safely, and it is idempotent on `client_uuid`. Never insert manual movements from app code.
14. Authorization lives in the database (RLS + security-definer RPCs). UI checks only hide things. Server Actions re-check the session.
15. **Every sale is local-first.** The till writes it to its outbox (with its receipt number) in one IndexedDB transaction, prints, then syncs through `complete_order`. Never call `complete_order` from UI code; never block a sale on the network. A sale the server refuses is kept, reported (`sync_failures`) and shown to managers; it is never dropped.
16. **Permissions are a matrix in the database** (`role_permissions`, one row per org and role, `allow` / `approve` / `deny` plus money limits). Every Phase 5 RPC calls `private.require_permission` with the actor's role (the lower of the signing key's role and the member's role now); `complete_order` reads the role's `max_discount_bp`. The owner row is fixed at full rights. The till only follows the matrix (`src/lib/permissions.ts` mirrors `private.permission_for`).

## Roles & access

| Role | Scope |
|---|---|
| `owner` | everything in their org and every branch; staff (managers and cashiers, never another owner except by invitation/transfer), invitations, ownership transfer, stores, the permission matrix (`/settings/permissions`) |
| `manager` | only branches listed in `member_stores`; catalog, stock (non-sale movements), registers and till pairing, cashiers of their own branches (`/staff`: add, edit, PIN reset, deactivate), branch settings, `/shifts`, `/loss-prevention`, `/audit`; till actions as the matrix allows (default: all) |
| `cashier` | only branches listed in `member_stores`; read catalog, sell, open/close their own drawer, add customers; refunds, voids, no-sale, overrides, cash movements as the matrix allows (defaults in `private.default_role_permissions`) |
| device | a paired till's own session (`org_members.kind = 'device'`, role `cashier`, one branch). Reads its branch and syncs; it never acts unsigned (`resolve_actor` refuses it), so every action needs a member's PIN-unlocked key. Never in staff counts, staff lists or the till's member list |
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
| `…0015_offline` | Phase 4: `sync_xid` (xid8) on catalog/customers/stock/held + `pos_sync_pull`; `variant_price_history`; `private.member_keys` (PIN-wrapped member keys, HMAC proofs); `complete_order` v3 (acting member + proof, signed approvals, device `receipt_seq` with `/2` collision suffix, records archived items / inactive customers / closed shifts with flags); `held_orders` + `save_held_order` / `update_held_order`; `sync_flags`, `sync_failures` (+ `report_sync_failure`, `retry_sync_failure`, `resolve_sync_item`); `register_devices` (+ `claim_register`, `register_heartbeat`, `register_sync_status`); `organizations.sync_alert_hours`; `set_my_pin` for every role; `open_shift(…, p_shift_id)` |
| `…0016_pin_length` | PINs are 6 digits for every member: `member_pins.pin_length` (6, or null for a PIN set before the rule), `set_my_pin` accepts exactly 6 digits |
| `…0017_permissions` | Phase 5: `permission_level` enum, `role_permissions` (+ backfill and org insert trigger), `organizations.shift_variance_threshold` / `return_window_days`, `private.role_permission` / `permission_for` / `require_permission` / `approver_allows`, `discount_approvals.kind`, `request_approval`, `save_permissions` |
| `…0018_shifts_cash` | `shifts.cashier_member_id` (drawer owner), blind-count columns (`counted_breakdown`, `close_summary`, `terminal_totals`, `variance_status`…), `cash_movements` (+ `cash-receipts` bucket), `private.shift_totals` / `counted_cash` / `breakdown_digest`, Z numbers (`shifts.z_seq` / `z_number`, `register_counters.last_z_seq`, `private.z_number`), `open_shift` v3 (signed actor), `close_shift`, `approve_shift_variance`, `record_cash_movement`, `attach_cash_movement_photo`, `shift_report`; no direct shift writes |
| `…0019_returns` | returns by sale or without receipt (`returns.order_id` nullable, receipt `{STORE}-{REGISTER}-R{seq}`, `kind` return/exchange, `refund_mode`, `late`, `no_receipt`), `return_items.disposition` restock/damaged, `payment_method` `exchange`, `private.refund_line` / `return_digest` / `order_refundable` / `apply_return`, `complete_return`, `find_order_for_return`, `sync_xid` on `return_items` |
| `…0020_pos_events` | `pos_events` (voids, cancelled carts, no-sale, reprints, price overrides), `record_pos_events`, `complete_order` v4 (role discount limit, `price_override`, drawer owner, exchange credit), `complete_exchange`, `pos_sync_pull` v2 (permissions, settings, drawer owner, returned quantities, `last_return_seq`, `last_z_seq`), sync failures for every outbox kind, `loss_prevention_summary` / `loss_prevention_events`, `search_audit_log`; drops `organizations.max_cashier_discount_bp` |
| `…0021_staff` | `org_members.kind` (person/device) + `login` (email/pin/device) + `deactivated_at/by`, `member_pins.must_change`, `registers.paired_member_id`, `pairing_codes` (hash only, 15 min, single use), `invitations` + `invitation_stores` (token hash, 7 days), plan-limit triggers (`max_users` active people, `max_registers` active registers; hints `plan_limit_staff` / `plan_limit_registers`), staff RPCs, `change_pin_on_till`, `redeem_pairing_code` (service role only), `staff_list`, `store_devices`, `my_access_removed`, `resolve_actor` without devices, `pos_sync_pull` v3 (people only, `must_change`) over `private.pos_sync_pull_v2` |
| `…0022_owner_protection_invites` | `organizations.primary_owner_member_id` (+ triggers: set on first owner, protected, column not writable by owners), `private.email_outbox` + `claim_pending_emails` / `mark_email_sent` (service role), `update_staff` / `set_staff_status` with `p_pin` returning `{ok, reason}`, `private.owner_change_check` / `owner_changed`, `transfer_ownership` moves primacy, `staff_list.is_primary`, `invitations.verify_hash`, `private.join_invitation` / `usable_invitation`, `accept_invitation` (email-link session), `invitation_lookup`, `new_invitation_verification`, `accept_invitation_new_account` (service role) |
| `…0011_catalog_inventory` | Phase 2: `products.search_text` (Arabic-normalised, trigram), `products.image_path`, `product_variants.low_stock_threshold`, `org_barcode_counters` + EAN-13 auto-barcodes, `inventory_movements.reason_code` + `seq`, RPCs `adjust_stock`, `variant_movements`, `search_products`, `search_inventory`, `save_product`, `import_products`, `catalog_conflicts`, `reorder_categories`, storage bucket `product-images` |

Notes:
- `order_items` and `return_items` carry `store_id` too (beyond the original plan) so branch RLS is a direct column check and offline sync can filter by branch.
- VAT: `products.tax_rate_bp` (basis points, default 0), `organizations.prices_include_tax`, and tax columns on orders/lines. Unused until a shop enables tax (ETA is Phase 9).
- **Barcodes:** a variant saved without a barcode gets an internal EAN-13 `29` + 10-digit per-org sequence + check digit (`assign_variant_barcode`). Prefixes `20`–`28` are reserved for scale-printed labels (Phase 3). User barcodes are kept; 13-digit numeric ones must have a valid check digit.
- **Unit ↔ weight is fixed** once a variant has stock history (`private.assert_sell_by_unchanged`, used by `save_product` and `import_products`): 12 pieces must never turn into 12 g. Add a new variant instead.
- **Low stock:** `product_variants.low_stock_threshold` (pieces or grams), one value per variant applied in every branch. Status: `on_hand <= 0` → out, `<= threshold` → low.
- **Sales (`complete_order(p_order jsonb)`):** one self-contained JSON payload (Phase 4 queues it unchanged). Idempotent on `client_uuid` (advisory lock + lookup; a retry returns the first result with `replayed: true`, consumes no receipt number and needs no new approval). A replay whose goods (lines, order discount, customer) differ from the stored `request_hash` is refused with `replay_mismatch` (the client shows the earlier receipt and re-keys the cart). Errors without a server answer are the only ones shown as "network" (safe to retry). Names and costs come from the catalog. A device payload (`device_id`) keeps the price it was rung up at if the variant had that price and tax rate in the last 30 days (`variant_price_history`, flagged `price_differs`); anything else is `price_unknown`. A payload without `device_id` still gets `price_changed`. `expected_total` must equal the server total. Errors carry a `hint` key mapped to `pos.errors.*`. Stock rows are locked in variant order (no deadlocks). Timing: `supabase/scripts/perf-complete-order.sql`, retry race: `supabase/scripts/concurrency-complete-order.sh`.
- **Pricing:** line discount (percent in basis points, or piasters), then the order discount on Σ nets, split across lines by largest remainder (ties → earlier line) and stored as `order_discount_share`; tax per line (included or added). `private.price_order` and `src/lib/pricing.ts` must stay identical: both test files share the same vectors.
- **Receipt numbers:** `{STORE}-{REGISTER}-{seq:6}` from a per-register counter (`register_counters`), assigned by `complete_order`. A payload may carry `receipt_seq` (Phase 4 devices), at most 10,000 ahead of the counter; the counter then jumps to the highest seq.
- **Scale labels:** EAN-13 `{prefix}{PLU}{value}{check}` per store (`prefixes` 2–28 but never 29, `plu_length` 4–6, `value` = grams or piasters, 4–6 value digits). Parsed by `private.parse_scale_barcode` and `src/lib/scale-barcode.ts` (keep identical). An exact barcode/SKU match always wins over label parsing. PLUs are set in the product form or the import/export `scale_plu` column (weight variants only, stored without leading zeros, unique per org as numbers; an empty import cell keeps the current PLU). Weight labels are the recommended default. Price labels charge the printed price; grams are derived (`round(price × 1000 / ppk)`), so a stale label price can't be detected.
- **Offline (Phase 4):** see "Offline till" below.
- **Discount approvals:** a member whose discounts exceed their role's `role_permissions.max_discount_bp` of the subtotal (owners: no limit) needs a one-time approval (`request_discount_approval`: approver = active owner/manager with branch access + bcrypt PIN; every 5th wrong PIN locks it 15 min, doubling up to 24 h (only a correct PIN or `set_my_pin` resets); a cashier with 10 wrong PINs in an hour is refused; failures are audited as `pin.failed`; approval is bound to the cart's `client_uuid`, the requester, an amount, and expires in 10 min).
- Never edit an applied migration. Add a new timestamped file, run `pnpm db:reset && pnpm test:db && pnpm db:types`.

## Offline till (Phase 4, `src/features/pos/offline/`)

- **Database:** `db.ts`, one Dexie DB per register (`pos-{registerId}`): config (org/store/register/open shift), counter (`nextSeq`), catalog, stock, customers, members (+ wrapped keys), PIN throttle, acting session, held, carts (per member), outbox, sales. The device id lives in `localStorage` (`pos:deviceId`).
- **Boot** (`boot.ts`): `claim_register` (one device per register; another device seen in 7 days → "in use", owner/manager may force; counter = server `last_seq + 1`), then a full pull. Offline it boots from what it has; never set up → "connect once".
- **Pull** (`pull.ts`, `pos_sync_pull`): rows with `since ≤ sync_xid < xmin(snapshot)`, paged by `(sync_xid, id)`, cursor stored only after the last page (a long transaction that commits late is never skipped). Settings, open shift, members and keys come in full each page. Archives are just rows with `is_active = false`. A held cart with queued changes keeps the local copy.
- **Outbox** (`outbox.ts`): `sale`, `open_shift` (device-chosen shift id), `customer`, `held_save`, `held_update`. The sync engine (`sync-engine.ts`) sends the oldest pending row first: no answer → backoff (2 s doubling, max 5 min) and the cycle stops (order kept); auth → one refresh, then pause; refused → `failed`, reported to `sync_failures`, retried every 10 min, and the next row goes on. A row left `syncing` by a closed tab is resent (same `client_uuid` → replayed). `open_shift` / customer answers rewrite queued sales before their first send. Refused held changes give way to the server copy. Synced outbox rows are kept 7 days, sales 30.
- **PINs are 6 digits for everyone** (`set_my_pin`; not one repeated digit, not a run). A PIN set before the rule (`member_pins.pin_length` null) still works, but `requireAppContextWithPin()` (the `(app)` and `(pos)` layouts) sends the member to `/change-pin` at their next sign-in, before anything else.
- **Identity** (`keys.ts`, `identity.ts`): every member sets a PIN (`/settings/pos`, `/change-pin`, or on the lock screen); the browser makes a 32-byte secret, wraps it with the PIN (PBKDF2-SHA256 600k → AES-GCM) and `set_my_pin` keeps the secret (private schema). Every sale is signed: the member selling unlocks the till with their PIN after every load (lock screen, also "switch user"); the key stays in memory and signs sales (`sale|uuid|register|member|total|sale_digest` — lines, order discount, payments and device time; shift/customer excluded because the till re-points them), approvals (`approve|uuid|amount`, `takeover|resume or discard|cart|member`) and held changes. The server checks the HMAC (`private.verify_proof`), so another session can sync them.
  - **Cashier keys** are pulled by every till of the branch (wrapped). **Owner/manager keys never leave the server**: a 4–6 digit PIN wrapped key can be brute-forced by anyone who pulls it. They **enroll per till** instead (`enroll_till_key`, online, 6-digit PIN required: server PIN check with the approval throttle, on the register's current device, audited `till_key.enroll`); the till keeps that key (Dexie `tillKeys`) wrapped by the PIN **bound to that browser** (the PIN is HMAC'd with a non-extractable device pepper before PBKDF2, so a copied blob can't be cracked elsewhere) and it signs only for that register.
  - **Revocation:** a new PIN, a role or status change, losing a branch (its registers' till keys) or the register moving to another device revokes keys (`private.revoke_member_keys`, `claim_register`); the pull's `till_keys` tells a till which enrollments still work. A signature never carries more rights than the lower of the key's role and the member's role now.
  - **Approvals:** signed on the till only up to `organizations.max_offline_approval_bp` / `max_offline_approval_amount` (default 20% / 500 EGP), by an approver enrolled there; otherwise `request_discount_approval` online (server PIN check, `approval_id`, valid 24 h). Takeovers of held carts need an enrolled approver. An approval signed by an approver who left since still counts if their key was made as owner/manager (flag `approver_inactive`).
  - Revoked keys verify only what they signed before revocation, and only for 7 days. Local throttle mirrors the server (5 → 15 min, doubling, 24 h cap; 20 failures block that key on the till).
  - **Residual risk:** cashiers' wrapped keys reach every till of the branch, so a cashier can brute-force another cashier's 6-digit PIN offline (a GPU makes that hours, not years) and sell as them (cashier rights only; flags and audit still apply). An approver's till key can only be guessed on that till, through the browser, one PBKDF2 run per guess (days for 6 digits); approvals it signs are capped and limited to that register. Offline PIN checks can't be stronger than the device they run on.
- **Safety:** sign-out (`SignOutButton`), switching register and "reset this device" (`/sell/setup`) are refused while anything is unsynced (a refused sale already reported to `sync_failures` no longer counts: the server has it). `navigator.storage.persist()` is requested at boot; the sync panel warns when refused. The login page clears the cached till page and member keys (`forgetSignedInData`).
- **Devices:** `register_devices` has one row per (register, device); `released_at` marks a device another one took over. Device mode in `complete_order` (archived items, old prices, closed shifts) needs a device that holds or held the register (`unknown_device`). A device that lost its register still pushes what it sold (push-only engine). Device ids are readable by owners/managers only.
- **Prices:** a device price is accepted if the variant had it (with that tax rate) within 48 h before the sale's time, and within the last 7 days; the sale's time for this can't predate the device's claim of the register or a week ago (a backdated sale can't reach old prices); else `price_unknown`.
- **Failures:** `retry_sync_failure` runs the stored payload as the cashier who reported it (`pos.retry_reported_by`), never with the manager's rights; another member can't overwrite a reported payload. A failure a manager dismissed answers the till's next send with `dismissed` (the till drains it). Errors with a SQLSTATE but no hint (bad data, constraints) are refusals, not retries; unknown server errors become refusals after 30 tries.
- **Managers:** `/sync` lists register health, refused sales (retry from the server copy, or close with a note) and flags (`negative_stock` when sold offline, `price_differs`, `inactive_item`, `inactive_customer`, `late_shift`, `receipt_number_conflict`, `offline_approval`, `member_inactive`, `revoked_key`). The dashboard shows a banner for registers silent longer than `organizations.sync_alert_hours` (default 4) with a shift open, or holding pending sales that old.
- **Tests:** `supabase/tests/11_offline.test.sql`, `tests/unit/offline.test.ts`, `tests/e2e/offline.spec.ts`, `supabase/scripts/concurrency-complete-order.sh` (10 parallel sends → 1 order).

## Shifts, cash, returns, permissions (Phase 5, plan: `docs/phase5-plan.md`)

- **One shift = one cashier's drawer** (`shifts.cashier_member_id`). Another cashier unlocking the till must count it first (handover screen in `sell-app.tsx`); owners/managers may ring up on it. A cashier's sale, refund or cash movement on someone else's drawer is refused (`drawer_handover`) unless it comes from a device that holds the register (then kept and flagged `other_cashier`). Another cashier may close a drawer only from that register's till (flagged `closed_by_other`), never remotely.
- **Blind count on the server too:** cashiers can't read `payments` (owners/managers only), so they can't rebuild expected cash online. Residual risk: the till's own IndexedDB holds the shift's sales, so a cashier with the browser's dev tools could still compute it; offline checks can't be stronger than the device.
- **Blind count:** `close-shift-dialog.tsx` never shows the expected amount. `expected = opening + cash sales − cash refunds + pay-ins − pay-outs − expenses` (`private.shift_totals` = `src/lib/shift-math.ts`, shared vectors; change and exchange credit never count). Off by more than `shift_variance_threshold`: recount, then an owner/manager PIN (approval kind `variance`, signed on the till up to the offline cap, else online), or close as `pending` (flag `variance_pending`, approved later on `/shifts/[id]`). The server computes the authoritative expected cash when the close syncs (after every row queued before it). X/Z reports print from the till's own rows (`offline/shift-totals.ts`); the server copy is `/shifts/[id]`. Z-reports are numbered per register `{STORE}-{REGISTER}-Z{seq:6}` by the device (Dexie counter `zSeq`, sent as `z_seq`); a number the register already has (two devices) gets the next one and a `receipt_number_conflict` flag, never a refused close.
- **Cash movements** (`record_cash_movement`): pay-in / pay-out / expense, reason, an 80 mm slip (printed at once with auto-print, else from the confirmation's "Print slip"; amount, reason, who, approver, signature line), optional receipt photo (kept in Dexie `attachments`, uploaded to `cash-receipts` once the movement synced, linked once by `attach_cash_movement_photo`).
- **Returns** (`complete_return`): by the sale's `order_client_uuid` (a till returning a sale it hasn't synced names lines by their number, `line`; the outbox sends the sale first), or without a receipt (`variant_id` + price, cash only). The order row is locked; `over_return` if more than sold minus returned. Per line: `amount = last ? line_total − refunded : least(round_half_up(line_total × q / sold), line_total − refunded)` (`private.refund_line` = `src/lib/refund.ts`). Refund to the original tenders (each ≤ what is left refundable in it) or cash. Exchange credit is its own bucket and never goes back as "original" cash (only a cash-mode refund, whose approval names cash). The till offers original tenders only when it knows every earlier refund of the sale (none from another register), else cash. The return window is judged at the device's time only for a device return, never before the sale or the device's claim of the register; reports filter on server time. `restock` → `return +q`; `damaged` → `return +q` and `waste −q` (`reason_code damaged`). No-receipt and late returns (after `return_window_days`) need `return_no_receipt`. Another register's receipt: `find_order_for_return` (online only). Offline over-returns are refused at sync and kept in `sync_failures` (decided with the owner).
- **Exchange** (`complete_exchange`): return + new sale in one transaction, one outbox row. Credit = the smaller total, as an `exchange` refund and an `exchange` tender; the rest is paid, or refunded in cash. A dismissed exchange (reported under its return's key) writes nothing, not even its sale.
- **Till bookkeeping:** local sales are found by `shiftId` (Dexie v4 index). When the server answers `open_shift` with another shift, the outbox payloads and the local sales, returns, cash movements and events are re-pointed. A pull never brings back a shift whose `close_shift` is still queued or refused.
- **Approvals:** `discount_approvals` holds every kind (kinds = permission keys, plus `discount` and `variance`). Signed on the till: `approve|<kind>|<subject>|<amount>[|<binding>]` (discounts keep `approve|<cart>|<amount>`), capped by `max_offline_approval_amount`; online: `request_approval(…, p_binding)` (server PIN check, throttled), which needs an active approver. The approver's own role must `allow` the key outright. Refund approvals are bound to the destination (`cash` / `original`); a price-override approval's amount is the cart's whole reduction off the catalog price. `approval-gate.tsx` asks once for several keys.
- **Drawer events** (`queueEvent`, one outbox row each): every line removal or quantity decrease (`void_line`, mis-scans included), cancelled cart (`void_cart`), `no_sale` (logged now; ESC/POS drawer kick later), `reprint`, `price_override`. Signed: `event|<uuid>|<register>|<member>|<kind>|<amount>`.
- **Signatures added:** `return|…|<expected_total>|<return_digest>`, `close_shift|<close_uuid>|<register>|<member>|<counted>|<breakdown_digest>`, `cash|<uuid>|<register>|<member>|<kind>|<amount>|<reason>`, `open_shift|<shift>|<register>|<member>|<opening>`. A sale line's `price_override` is appended to `sale_digest` only when present (old signatures unchanged). Shift ids are never signed (the till re-points queued rows).
- **Outbox kinds** now also `close_shift`, `cash_movement`, `return`, `exchange`, `pos_events`. Refused ones are kept, reported (`report_sync_failure(…, p_kind)`) and retried by managers like sales (`REPORTED_KINDS`).
- **Receipts** print a Code 128 barcode of the receipt number (`src/lib/code128.ts`, scanned back for returns). `PrintJob` covers sale receipts, return receipts, X/Z reports and cash slips.
- **Managers' pages:** `/shifts` (+ `/shifts/[id]`), `/loss-prevention` (per member: voids, refunds, discounts, no-sale, overrides, variances; drill-down to events), `/audit` (owners: whole org; managers: their branches' rows and their own actions), `/settings/permissions` (owner).
- **Tests:** `supabase/tests/12_shifts_cash.test.sql`, `13_returns.test.sql`, `14_permissions.test.sql`, `tests/unit/phase5.test.ts` (+ outbox cases in `offline.test.ts`), `tests/e2e/shift-returns.spec.ts` (offline return, exchange, pending blind count), `tests/e2e/handover.spec.ts` (owner's drawer, cash slip, a cashier's handover count, numbered Z-report, next drawer), `supabase/scripts/concurrency-complete-return.sh` (10 parallel returns of one line → 1).

## Staff, pairing, invitations (plan: `docs/staff-plan.md`)

- **PIN-only staff** (`/staff`, `add_staff`): name, phone, role, branches and an initial 6-digit PIN typed by an owner/manager. The server (service role, `src/lib/supabase/admin.ts`) makes an inert account (`staff-<uuid>@staff.invalid`, random password nobody keeps, `app_metadata.kind = staff`, `created_by`); `add_staff` runs as the signed-in user, checks every rule and links it, and the action deletes the account if refused. The manager's browser wraps the member key with the initial PIN. `must_change` = set by someone else: the till asks for a new PIN after unlocking (`change_pin_on_till`, online, current PIN checked with the usual lockout; approvers re-enroll), web users go to `/change-pin`. Offline that member can't sell until they change it.
- **Role rules** (`private.can_manage`): owners manage anyone; managers only cashiers of branches they hold, granting only those branches. Nobody becomes owner by an edit; nobody edits, resets or deactivates themselves; the last-owner trigger stays.
- **Deactivate** (`set_staff_status`): history kept, keys revoked (`revoke_member_keys`), gone from tills at their next pull (members come in full). A sale signed offline after the deactivation fails `verify_proof` at sync → refused, kept in `sync_failures`. A user with only disabled memberships is signed out with "access removed" (`/auth/signout`, which never signs out an active member).
- **Pairing** (`/settings/registers` → `/pair`): an owner/manager makes an 8-char Crockford code (QR = `/pair?code=…`) for a new register (counts against `max_registers` with other pending codes) or to replace an existing register's device. `pairDevice` makes a device account, `redeem_pairing_code` (service role; wrong guesses throttled per client and overall) creates the register if new, a `device` member of that one branch, releases the register's old device (push-only, like a takeover), and the browser is signed in as the device. `unpair_device` disables it (refused while it reported unsynced rows unless forced).
- **Invitations** (owners → managers/owners): `create_invitation` (seat reserved while pending) makes **no auth account**. The app emails the link itself over SMTP (`src/lib/email.ts`, `features/staff/emails.ts`): `/invite/<token>?v=<verify>`, where `verify` (hashed in `invitations.verify_hash`) only travels by email; the owner's copyable link has no `v`. On `/invite/<token>` (reads go through `invitation_lookup`, service role, `features/staff/invitations.ts`):
  - a **new address** with a valid `v` chooses name + password and only then is the account made (`acceptInvitationNewAccount`: `admin.createUser` with the mailbox proven by `v`, then `accept_invitation_new_account` re-checks `v` and that the account is that address, made minutes ago, in no org; refused → the account is deleted). Without `v` (shared link) the page offers "email me the invitation link" (`new_invitation_verification`: new `v`, once a minute, old `v` dead).
  - an **existing account** signs in by a Supabase email link (`signInWithOtp`, `shouldCreateUser: false`, template `supabase/templates/magic_link.html` → `/auth/confirm`), then `accept_invitation` (needs that email-link session, `amr` otp) and sets its password, signing out its other sessions.
  Resend makes a new link and `v` (old ones dead), revoke, 7-day expiry.
- **Ownership transfer** (`transfer_ownership`): to an active manager with an email login; org name typed + owner's PIN (throttled). The old owner becomes a manager of every active branch; if they were the primary owner, the new owner becomes primary.
- **Owner protection** (`…0022`): `organizations.primary_owner_member_id` (the founding owner, set by the first owner insert) can't be demoted or deactivated by anyone, by any path (`protect_primary_owner` trigger, `primary_owner` hint), only replaced by their own transfer; owners can't edit the column. Demoting, deactivating or reactivating another owner, and inviting an owner (`update_staff` / `set_staff_status` / `create_invitation`, all return `{ok}` or `{ok: false, reason}`) needs the acting owner's PIN (`private.owner_pin_check`) (`private.owner_change_check` → `check_approver_pin`, same throttle); every refusal is audited (`owner.change_refused`), success as `owner.demote` / `owner.deactivate`. The last owner is kept by `ensure_org_has_owner`. The affected owner is emailed (a reactivation emails the primary owner instead, unless they did it): the RPC queues `private.email_outbox` in the same transaction, the action sends it right after (`claim_pending_emails` with a 5-minute claim lease / `mark_email_sent`, service role, 5 tries; a failed one goes with the next owner change). Invitations: at most 30 a day per org, at most 10 emailed links each; rejoining by invitation forces a new PIN. `org_members` now has two FKs to `organizations`: name the embed (`organizations!org_members_org_id_fkey`).
- **Plan limits** are enforced by AFTER triggers on `org_members` / `registers` (every path: RPCs, direct inserts, reactivation), plus pending invitations/codes at creation. No subscription row = no limit (platform/test data).
- **Keys from a PIN someone else set are provisional** (`member_keys.provisional`): they reach the till but `verify_proof` never accepts them, and `enroll_till_key` refuses while `must_change`, so whoever typed the PIN can't sign as that member. Reactivation and role changes revoke keys and set `must_change`, so the member comes back in through the till's PIN change ("enter your current PIN", checked by `change_pin_on_till`: only for `must_change`, only from the device the session claimed, per-caller cap like approvals).
- **Devices are bound to their register** (`private.device_may_use` in `claim_register`, `pos_sync_pull`, `enroll_till_key`, `change_pin_on_till`; `claim_register_v1` / `enroll_till_key_v1` keep the 0015 bodies). Re-pairing a register turns its old device off, refused (`previous_device_pending`) while it reported unsynced rows. A paired till has no sign-out button (nobody could sign it in again); unpair it from `/settings/registers`.
- **Accepting an invitation** needs a session from an email link (`amr` otp; a password session gets `invitation_reauth` and can ask for a link) and sets the account's password, signing out its other sessions: an account someone pre-registered with the invitee's address is taken back. Production should still keep email confirmations on.
- **`/pair`** checks the code and the throttle (`pairing_precheck`, per client address from the platform header, and overall) before any account is made.
- **Residual:** a device session has a cashier's read rights in its branch (catalog, customers, members' names/phones, its till's shift report). Owner emails that keep failing stay in `private.email_outbox` (no retry job yet).
- **Tests:** `supabase/tests/15_staff.test.sql`, `16_owner_invites.test.sql`, `tests/unit/staff.test.ts`, `staff-emails.test.ts`, `tests/e2e/staff.spec.ts`, `owner-invites.spec.ts` (reads mail from Mailpit's API).

## Launch checklist

Before the first production deploy (and when moving to a new Supabase project):
- [ ] `SUPABASE_SERVICE_ROLE_KEY` set on the server only (never `NEXT_PUBLIC_`): staff/device accounts, pairing, invitation lookups, the email outbox.
- [ ] `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`: the app's own mail (invitations, owner notices). Use the same provider as Supabase Auth's SMTP, with SPF/DKIM for the sender domain.
- [ ] `NEXT_PUBLIC_SITE_URL` is the production origin (links in emails).
- [ ] Supabase Auth: the templates in `supabase/templates/` (`magic_link.html`, `confirmation.html`) copied into the dashboard, and `<site>/auth/confirm**` in the allowed redirect URLs.
- [ ] Supabase Auth: email confirmations **on**, custom SMTP configured.
- [ ] All migrations applied, then `pnpm db:types` committed; `pnpm test:db` green against a fresh local reset.

## Onboarding flow

`/signup` → (profile created by trigger) → `/onboarding` → `create_organization` RPC atomically creates
org + owner membership + store `MAIN` + register `R1` + `trialing` subscription on the default plan
(`trial_ends_at = now() + 14 days`) → `/`. One org per owner for now.
`src/proxy.ts` refreshes the session and redirects signed-out users to `/login`.
`requireAppContext()` in `src/lib/auth.ts` (the data access layer) redirects users with no org to `/onboarding`; `requireAppContextWithPin()` also sends members with a pre-6-digit PIN to `/change-pin`.

## Folder structure

```
src/
  app/                 routes only (thin): (auth)/login, (auth)/signup, auth/callback,
                       (onboarding)/onboarding, (app)/ (guarded shell), manifest.ts, icons/
  features/<area>/     vertical slices: actions.ts (Server Actions), schemas.ts (zod), components/
                       pos/ (sell screen: cart reducer, payments, scanner, receipt/, components/, offline/),
                       sync/ (managers' sync page: failures, flags, register health),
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
- **Data access:** server code uses `createClient()` from `@/lib/supabase/server` (user session, RLS applies). The only service-role client is `src/lib/supabase/admin.ts` (server-only): inert staff/device accounts, `pairing_precheck` / `redeem_pairing_code`, invitation lookups and new-account accepts, the email outbox. Don't widen it; rules stay in RPCs.
- **Mutations** that touch several tables go through one RPC (atomic), like `create_organization`, `save_product`, `import_products`, `complete_order`.
- **Server Actions** return `ActionResult` (`src/lib/action-result.ts`): `{ ok: true, data }` or `{ ok: false, error, fieldErrors }`, with translation keys. They re-validate everything the browser validated and call `requireEditor()` for writes.
- **Lists** keep filters in the URL (`?q=&category=&stock=&status=&page=`) via `useUrlParams`, and render on the server through `search_products` / `search_inventory` (50 per page).
- **Search performance:** search functions are plpgsql so the pattern is computed once. SQL helpers with `set search_path` are never inlined, so don't call them per row in hot queries. Build per-row JSON only for the returned page. Target < 100 ms at 10,000 variants; check with `supabase/scripts/perf-search.sql`.
- **Arabic search:** `private.normalize_search()` (SQL) and `normalizeSearch()` (`src/lib/search-normalize.ts`) must stay identical.
- **Import/export:** one column list (`src/features/import-export/columns.ts`) drives the template, the parser and the export, so export → edit → import round-trips. Files are parsed in the browser. The server re-validates (`validateRows`) and checks the DB, and commit is all-or-nothing and refused while any row has an error. Existing variants are matched by SKU, else by barcode. The `stock` column only applies to new variants (negative values are accepted on update rows, since exports contain them). `active` is per variant and never archives a whole product. CSV exports escape formula-like cells (`CSV_FORMULA`) but leave negative numbers plain. The products export includes costs, so it is owners/managers only.
- **Sell screen** (`/sell`, route group `(pos)`, no sidebar): rendered in the browser only (`sell-screen-loader` → `TillGuard` → `SellApp`), from the till's IndexedDB (see "Offline till").
  - **Shared till:** the open cart belongs to the member selling (Dexie `carts`, per member), so the next member always starts empty and gets theirs back on unlock. Held orders are in the database (`held_orders`) and keep their owner. Only the owner resumes or discards one directly; anyone else needs an owner/manager approval signed on the till (PIN), audited as `held_order.resume`, and it then becomes theirs. A cart is never paid by anyone but its owner. Phase 3 localStorage carts are moved into Dexie once (`migrate-local-storage.ts`).
  - **One tab per register:** `register-lock.ts` holds the Web Lock `pos-register:{id}` while a tab sells (`till-guard.tsx`). A second tab shows "already open in another tab" and waits in the lock queue (it becomes active by itself when the other tab closes); "use here instead" steals the lock and the first tab shows "moved to another tab". Browsers without Web Locks aren't guarded. The register is a device cookie (`pos_register`, set on `/sell/setup`). Catalog reads come from the till's database (`offline/catalog.ts`, same rules as `pos_variants` / `pos_find_code`); sync calls go from the browser client (`offline/transport.ts`). The scanner is a keyboard wedge detected by key timing (`features/pos/scanner.ts`). Receipts are built from the sale saved on the till (`receiptFromSale`, printer-independent) and printed through `ReceiptPrinter` (browser print to an 80 mm named page today; ESC/POS + drawer kick later).
- **Images:** public bucket `product-images`, path `{org_id}/{product_id}/{uuid}.webp`, resized to 800 px WebP in the browser, uploaded with the user's session. New products get a client-chosen id so the image can be uploaded before the first save.
- **shadcn edits:** `dialog`, `sheet` and `sidebar` were adjusted so their screen-reader labels are translated. Keep that when re-adding components.
- **Tests:** every migration that adds a table or policy ships pgTAP coverage: cross-tenant isolation, roles, and in-org tampering (`07_tampering`). Run `pnpm test:db`. Check that a new test fails before the fix.
- Keep this file current when architecture or rules change.

## Git workflow

- **One branch per phase**, named `phase-N-<topic>` (e.g. `phase-3-sell-screen`), cut from an up-to-date `main`.
- Work and commit on the phase branch. When the phase is done (all checks green: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:db && pnpm build`, the full Playwright suite below, browser run-through, independent review), merge it into `main` and push `main` to `origin` (private GitHub repo).
- **Merge gate (no exceptions):** before any merge into `main`, run the **full** Playwright suite (`pnpm test:e2e`, never a `-g` subset) against a **fresh production build** of the branch's current code, with **no leftover servers**:
  1. stop every dev/prod server of this repo (`lsof -ti tcp:3000,3100` must print nothing);
  2. `pnpm build`, then `pnpm db:reset` (Docker and local Supabase running);
  3. `pnpm test:e2e` (Playwright starts its own `next start -p 3100`; the config refuses to reuse a server already on the port).
  Any code change after the run means running it again. A phase is **not done** until this passes; report failures and their fixes before merging.
- Never commit directly to `main`.

## Local dev accounts (seed, local only)

The password for all of them is in `supabase/seed.sql`. `owner@demo.test` (owner, "محمصة النخبة", PIN `258046`),
`cashier@demo.test` (cashier, Maadi branch, PIN `147036`), both with offline keys, `owner-b@demo.test` (second org), `admin@demo.test` (super admin).

## Roadmap

- **Phase 1 (done):** scaffold, full schema, RLS + tests, auth + onboarding + trial, seed, this file.
- **Phase 2 (done):** categories, products + variants + images, per-branch inventory with adjustments/history/low stock, Excel/CSV import + export, search at 10k+ variants. Plan: `docs/phase2-plan.md`.
- **Phase 3 (done):** POS sell screen: register setup, basic shift open, barcode/scale-label scanning, cart with weight items, line + order discounts with manager-PIN approval, held orders, customers, split payments, 80 mm receipts (browser print; ESC/POS + drawer kick later), keyboard shortcuts. `complete_order` writes order + lines + payments + sale movements atomically. Plan: `docs/phase3-plan.md`.
- **Phase 4 (done):** offline-first till: IndexedDB/Dexie, outbox sync through `complete_order`, device receipt numbers, held orders in the database, PIN user switching offline (signed), sync issues for managers. Plan: `docs/phase4-plan.md`.
- **Phase 5 (done):** shift close with blind count and variance approval, X/Z reports, cash movements, returns and exchanges (offline through the outbox), permission matrix enforced by the database, voids/no-sale/reprint/override events, loss-prevention view, audit viewer. Plan: `docs/phase5-plan.md`.
- **Staff (done, between 5 and 6):** PIN-only staff, till pairing, email invitations, staff edits/deactivation, ownership transfer, plan limits on staff and registers. Plan: `docs/staff-plan.md`.
- **Phase 6:** reports & dashboard.
- **Phase 7:** subscription billing (Paymob) + super_admin panel; enforce `plans.limits`.
- **Phase 8:** Footed accounting integration.
- **Phase 9:** Egyptian Tax Authority e-receipt (ETA) integration.

Do not build ahead of the current phase.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
