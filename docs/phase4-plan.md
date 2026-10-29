# Phase 4 — Offline-first POS

Status: **Approved (2026-10-29) and implemented (2026-10-30).** Deviations from this plan:
- Customers added offline sync with a direct insert (RLS already allows it; a phone already on file returns that
  customer and queued sales are re-pointed). No `add_customer` RPC.
- Every approval on the till is signed with the approver's key (PIN checked on the device, online too);
  `request_discount_approval` stays for an online `approval_id`, which `complete_order` still accepts (24 h).
- Open carts are not parked on sign-out or user switch: they stay with their member (Dexie `carts`) and come back
  when that member unlocks the till. Phase 3 held carts are moved into the till's database once and stay local.
- A member with a key unlocks the till with their PIN after every page load; one without a key yet sells unsigned,
  as the signed-in user only. Sales always carry `acting_member_id`.
- Wrong offline PINs are throttled on the till but not audited on the server (`pin.failed`) — out of scope.
- The service worker activates at once: build assets are never purged by version and pages are network-first,
  so a new worker can't strand an open till.
- The managers' screen is `/sync` (sidebar "Sync", owners/managers); the stale-register banner is on the dashboard.
- The sync engine also wakes when the head row's backoff ends (not only on the 30 s timer), and the product grid
  reloads after a pull that changed catalog or stock.
- After the independent reviews (2026-10-30):
  - **Owner/manager keys are never pulled** (any cashier could brute-force them): approvers enroll per till
    (`enroll_till_key`, online, server PIN check); offline approvals are capped (org settings, default 20% / 500 EGP),
    above that the server checks the PIN online. Decided with the owner.
  - Every sale is signed (a member without a PIN sets one on the lock screen); the signature covers the lines,
    discount, payments and device time.
  - Retries run as the reporting cashier; device mode needs a registered device; prices within 48 h of the sale;
    revoked keys for 7 days; storage caps on failures and held orders; device ids for owners/managers only.
  - Drains: dismissed failures settle on the till, reported failures don't block sign-out, refused `open_shift`
    clears the shift and its sales move to the real one, hint-less SQL errors don't stall the queue, a device that
    lost its register still pushes, the sold cart is cleared in the sale's transaction.

## Context
Phase 3 sells only while online: `/sell` is server-rendered, the catalog comes from RPCs, `complete_order` runs before the
receipt prints, and held orders live in localStorage. A shop loses its till when the internet drops. Phase 4 makes the
till work **a full day with no internet**, so that **no sale is ever lost or duplicated**.
(The brief says `complete_sale`. The existing RPC is `complete_order`, and it stays the one entry point.)

Branch: `phase-4-offline` from up-to-date `main`. This plan is copied to `docs/phase4-plan.md`. New dependency: `dexie`.
New dev dependencies: `fake-indexeddb` (Vitest) and `@playwright/test` (offline end-to-end tests).

Decisions (2026-10-29):
- **Every sale is local-first**, online too. One code path.
- **Offline identity uses a PIN-wrapped member key**: the server verifies signatures at sync.
- **The owner sync alert is an in-app banner** (no email or push).

---

## 1. Local schema (Dexie, one DB per register: `pos-{registerId}`)

| Table | Key | Contents |
|---|---|---|
| `meta` | `key` | `deviceId` (random, permanent) · `schemaVersion` · `pullCursor` · `lastPullAt` · `lastPushAt` · `persistGranted` |
| `config` | `'register'` | PosContext snapshot: org (name, `max_cashier_discount_bp`, `prices_include_tax`, `sync_alert_hours`) · store (code, receipt texts, `scale_barcode`) · register (id, code, name) · open shift (id or local-pending) |
| `counter` | `'seq'` | `nextSeq` (the register's receipt sequence, owned by this device) · `claimEpoch` |
| `categories` | `id` | id, parent_id, names, sort_order, is_active |
| `products` | `id` | id, names, category_id, tax_rate_bp, image_path, is_active, `search` (normalised, from `normalizeSearch`) |
| `variants` | `id`, idx `barcode`, `sku`, `scalePlu`, `productId`, `[isActive+categoryId]` | sell_by, price, price_per_kg, names, track_inventory, low_stock_threshold, is_active |
| `stock` | `variantId` | server `on_hand` (from pull) · `localDelta` (sum of this device's pending sales) |
| `customers` | `id`, idx `phone`, `name` | id, name, phone, is_active (+ customers created offline, `pending: true`) |
| `members` | `memberId` | name, role, has branch access, `wrappedKey` {salt, iv, ciphertext, keyId}, `pinAttempts`, `lockedUntil` |
| `session` | `'acting'` | acting member (who sells now) + unlockedAt. The key itself stays only in memory. |
| `outbox` | `seq` (auto, strict order), idx `status`, `clientUuid` | `{kind: 'open_shift' \| 'sale' \| 'held_upsert' \| 'held_resume' \| 'held_discard' \| 'customer', payload, proof?, status: pending \| syncing \| done \| failed, attempts, nextAttemptAt, lastError {hint, detail, at}, createdAt, result?}` |
| `sales` | `clientUuid` | full local sale (cart, priced lines, payments, receipt number, seller, timestamps, `syncStatus`) for receipts and reprints |
| `held` | `cartUuid` | held carts (mirror of the server `held_orders`) with `owner`, `version`, `dirty` |
| `carts` | `memberId` | each member's open cart (replaces the localStorage keys in `parked.ts`) |

Rules:
- Writes that must be atomic share one Dexie transaction: sale + outbox row + `counter.nextSeq++` + stock `localDelta` + cart clear.
- `done` outbox rows are kept for 7 days, so receipts and dedup still work. `sales` are pruned after 30 days if synced.
- A one-time migration moves the Phase 3 localStorage carts and held orders into Dexie (held orders go out as `held_upsert`).

## 2. Server changes (migration `…0015_offline.sql`, plus pgTAP)

1. **Delta cursor.** Add a `sync_xid xid8` column to categories, products, product_variants, customers, inventory_levels
   and stores (it doesn't depend on `updated_at`). A trigger sets it to `pg_current_xact_id()` on every insert and update.
   `pos_sync_pull(p_store_id, p_cursor, p_after_id, p_limit)` returns rows where
   `cursor ≤ sync_xid < pg_snapshot_xmin(pg_current_snapshot())`, ordered by `(sync_xid, id)`. Every transaction below xmin
   has finished, so a long import that commits late is never skipped. That is the bug a plain `updated_at` cursor has.
   - Archives (`is_active = false`) come through as normal changes. The catalog has no hard deletes (no delete policies),
     and the client keeps archived rows so old held carts still render.
   - Each response also includes the full member and key list for the branch, the org and store settings, and the
     register's server `last_seq`. These are small, so a full snapshot replaces local state and catches members who were
     removed. Pages hold 2,000 rows, and the first run loops until `has_more = false`.
2. **Price history.** `variant_price_history(variant_id, org_id, price, price_per_kg, tax_rate_bp, valid_from, valid_to)` is
   written by triggers on `product_variants` and `products`.
3. **Member keys.** `private.member_keys(member_id, org_id, key_id, secret bytea, wrapped jsonb, created_at, revoked_at)` lives
   in the private schema, so the API can't reach it. `set_my_pin(p_org_id, p_pin, p_secret, p_wrapped)` is opened to
   **all roles** (cashiers need PINs now). It keeps the bcrypt hash, rotates the key and revokes the old one.
   `enroll_offline_key(p_org_id, p_pin, p_secret, p_wrapped)` lets existing PIN holders add a key once: it checks the PIN
   through `check_approver_pin`'s throttle. The wrapped blob is made in the browser with WebCrypto: PBKDF2-SHA256 (600k)
   then AES-GCM. The pull ships only `wrapped`, never `secret`.
4. **`complete_order` v2** keeps the same payload, plus these optional fields:
   - `acting_member_id` + `member_proof` = `HMAC(secret, "sale|client_uuid|register_id|acting_member_id|expected_total")`.
     When the acting member isn't the session user, the proof is required (`extensions.hmac`). The acting member then
     replaces `auth.uid()` for `created_by`, the role and discount-limit check, and payments and movements.
     `orders.synced_by` records the session user.
   - `approval` = `{approver_member_id, amount, proof = HMAC(secret, "approve|client_uuid|amount")}` for offline approvals
     (writes a used `discount_approvals` row). An online `approval_id` stays valid. It must be unused and created at most
     24 h before the sync, instead of the old 10-minute window, because a queued sale can sync late.
   - **Price at time of sale:** each line carries `unit_price` and `tax_rate_bp`. These are accepted if they equal the
     current values, or a value from `variant_price_history` in the last 30 days, then flagged `price_differs`. Anything
     else → `price_unknown` (a real failure: tampering or a bug). `price_changed` goes away.
   - **Record what happened:** an archived variant or product, an inactive customer, or a closed shift no longer refuse a
     sale. They are recorded and flagged (`inactive_item`, `inactive_customer`, `late_shift`). These hard failures remain:
     no branch access, invalid payload, bad proof, `replay_mismatch`, `duplicate_request`, `totals_mismatch`, `price_unknown`.
   - **Receipt seq:** sent by the device every time (`receipt_seq` is required when `device_id` is present). A collision
     with another `client_uuid` (only possible after a forced device takeover) stores `…-000123/2` and flags
     `receipt_number_conflict`. The sale is never refused.
   - **Offline stock:** after the movements, every tracked variant whose `on_hand < 0` raises a `negative_stock` flag
     (sale made offline).
   - Idempotency is unchanged: advisory lock + `request_hash`. 10 concurrent retries give one order.
5. **Sync flags.** `sync_flags(id, org_id, store_id, register_id, order_id, variant_id, kind, detail, created_at,
   resolved_at, resolved_by)`. Members of the branch can SELECT them. Rows are written only by RPCs, and
   `resolve_sync_flag(id, note)` (owner or manager) resolves one.
6. **Sync failures.** `sync_failures(client_uuid pk, org_id, store_id, register_id, kind, payload, hint, detail, attempts,
   first_at, last_at, resolved_at)`. When a sale hits a permanent error, the device reports it with
   `report_sync_failure(...)`, so the payload also lives on the server: a manager sees it from any device, and it survives
   if the device dies. `retry_sync_failure(client_uuid)` (owner or manager) re-runs `complete_order` with the stored
   payload. The idempotency key still holds, so the retry can't duplicate.
7. **Held orders in the DB.** `held_orders(cart_uuid pk, org_id, store_id, register_id, owner_member_id, cart jsonb,
   status held | resumed | discarded | sold, version, parked_at, updated_at)`, with composite FKs.
   - **RLS:** members of the branch can SELECT. There are no insert, update or delete policies.
   - Writes go through `save_held_order` / `resume_held_order` / `discard_held_order`, each carrying the acting member
     plus proof. Only the owner can resume or discard. Anyone else needs a manager approval: online via PIN check, or
     offline via signed proof `"resume|cart_uuid|new_owner"`. The takeover is audited as `held_order.resume`.
   - `version` gives optimistic concurrency, and stale writes return `conflict`. `complete_order` marks the held row
     `sold`. The table is added to `tests.tenant_tables()`.
8. **Device ↔ register.** `register_devices(register_id pk, device_id, claimed_at, last_seen_at, pending_count,
   oldest_pending_at, app_version)`. `claim_register(register_id, device_id, force)` returns `last_seq`. If another device
   holds the register and was seen in the last 7 days, the claim fails unless an owner or manager forces it.
   `register_heartbeat(...)` runs on every sync cycle.
9. **Owner alert.** `organizations.sync_alert_hours` (default 4). `register_sync_status(org)` lists registers whose
   `last_seen_at` is more than X hours old, or that have pending sales older than X hours.
10. **Shift offline.** `open_shift` accepts a device-chosen `p_shift_id`. If another shift is already open, it returns that
    one, and the outbox rewrites the queued sales' `shift_id` before their first send (`shift_id` isn't in `request_hash`).
11. **Customers offline.** `add_customer(p_customer jsonb)`, idempotent on a client-chosen id. Within the outbox it runs
    before the sales that use it.

## 3. Sync flow

```
 sell ──▶ Dexie tx {sales, outbox(pending), counter++, stock.localDelta, cart clear} ──▶ receipt prints at once
                                   │
 SyncEngine (one per tab, inside the register Web Lock, so only the active tab syncs)
   triggers: after each write · 'online' event · every 30 s · tab focus · SW 'sync' event (where supported)
   1. PUSH  oldest pending row first, strictly in order:
        status=syncing (in Dexie) → call RPC → answer?
          ok / replayed            → done (+ server order id, receipt number, flags)
          network/5xx/timeout       → pending, backoff 2s·2^n (cap 5 min, jitter), stop this cycle
          401 (expired session)     → refresh the token once; otherwise pause and show "sign in again to sync"
          permanent hint            → failed + report_sync_failure, CONTINUE with the next row
                                       (one bad sale never blocks the day; open_shift / customer failures do block
                                        the sales that depend on them)
      A tab killed mid-call leaves `syncing`; at startup every `syncing` row becomes `pending` and is resent.
      That is safe: same client_uuid, same payload, so the server replays.
   2. PULL  pos_sync_pull until has_more=false → bulkPut + cursor in one tx. stock.on_hand replaced; localDelta
            recomputed from rows still pending.
   3. HEARTBEAT register_heartbeat(pending_count, oldest_pending_at)
```

- The **acting member** comes from a PIN unlock (the start of the day or a switch). The unlocked key stays in memory only.
  Each sale is signed at the moment it is made, so a reload doesn't need the key to sync. A reload does need a PIN to keep
  selling.
- **Offline boot:** the SW serves the cached `/sell` document. The page renders from Dexie `config` and `session`, not from
  server props. Online, the server props refresh `config`.
- **Service worker** (`public/sw.js`):
  - precaches `/sell` and `/sell/setup` plus every `/_next/static/*` asset the POS loads. After boot the client posts its
    loaded script and style URLs, and preloads every lazy POS chunk.
  - navigation is network-first with a 3 s timeout, then falls back to the cache.
  - static assets are cache-first.
  - product images are stale-while-revalidate, up to 500 entries.
  - Supabase calls are never cached.
  - A new SW version activates only when no POS sale is in progress (`skipWaiting` on message).
  - It is also registered in dev behind `NEXT_PUBLIC_SW_DEV=1` for testing.
- `navigator.storage.persist()` is requested at register setup, and the result shows in the sync panel.

## 4. Failure cases and how they are handled

| Case | Result |
|---|---|
| Offline sale, then reload, then reconnect | The sale is in Dexie before the receipt prints. After the reload the outbox resumes, and the sale syncs once. |
| Tab killed between the request and the response | The row stays `syncing` → reset to `pending` → resent → `replayed: true` → done. No duplicate. |
| Same sale sent 10× (concurrent or retry storm) | The advisory lock + `client_uuid` give one order, and 9 replies come back `replayed`. Covered by pgTAP and the concurrency script. |
| Device edits a cart that reuses a used key | `replay_mismatch` → failed. The earlier receipt is shown, and the manager sees it. Keys are new for every sale, so this means a bug. |
| Price changed while offline | The sale keeps the device price (found in history), is recorded as-is, and is flagged `price_differs`. |
| Price the server never had | `price_unknown` → failed and reported to the server → manager reviews it and retries or resolves it. |
| Stock goes below zero offline | Allowed, then flagged `negative_stock` for the manager after sync. |
| Item archived or customer disabled during the offline window | Recorded and flagged. The sale isn't refused. |
| Shift closed elsewhere (Phase 5) before sync | Recorded on its original shift and flagged `late_shift`. |
| Two registers offline at once | Separate sequences and counters. Shared stock goes negative and is flagged. No conflicts. |
| Same register on two devices | `claim_register` blocks it. A forced takeover can collide on receipt numbers → `/2` suffix + flag, nothing lost. |
| New or reset device | `claim_register` → `nextSeq = server last_seq + 1`. Blocked while the old device has fresh pending sales, unless forced. |
| Session expires during a long offline day | Selling continues on the PIN identity. The sync pauses with "sign in to sync". Sign-out is blocked, but sign-in still works. |
| Member deactivated or PIN changed while offline | Sales already signed stay valid, because the key was valid when signed (`created_at ≤ client_created_at`, server-clamped). New unlocks fail after the next pull. |
| Wrong PIN offline | Local throttle mirrors the server: lock 15 min after every 5th failure, doubling. After 20 failures the wrapped key is dropped until the next pull. Each failure is queued as a `pin.failed` audit row. |
| Storage evicted or user clears site data | Mitigated by `persist()`, the in-app reset being blocked, and sync within seconds while online. Pending rows also show in the owner's alert through the heartbeat. This can't be fully prevented in a browser, so the warning text says so. |
| Quota exceeded | The sale write fails *before* the receipt prints. The cashier gets an error, and nothing is recorded. |
| Held order changed on two devices | Version conflict → the server keeps the newer write, and the loser shows "held order changed elsewhere". |

## 5. App changes

- `src/features/pos/offline/`:
  - `db.ts` (Dexie schema + migrations)
  - `sync-engine.ts` (push/pull loop; a pure state machine with injected clock and transport, unit-tested)
  - `outbox.ts`
  - `pull.ts`
  - `catalog.ts` (local search and code lookup; reuses `normalizeSearch`, `parseScaleBarcode`)
  - `keys.ts` (WebCrypto wrap/unwrap/HMAC + local throttle)
  - `identity.ts`
  - `migrate-local-storage.ts`
- `api.ts`: `searchVariants`, `findCode`, `searchCustomers`, `recentReceipts` and `refreshVariants` now read Dexie.
  `completeOrder` becomes `queueSale`. `receipt-data.ts` builds receipts from the local `sales` row.
  `parked.ts` is replaced by Dexie `carts` and `held`.
- `sell-screen.tsx`, `top-bar.tsx`:
  - online/offline dot + pending count
  - a **"switch user"** lock screen (picker of branch members with keys → PIN)
  - offline approvals in `approval-dialog.tsx` (local PIN → signed approval)
  - **sign-out** is disabled with a warning while the outbox has pending or failed rows. Online it offers "sync now" first.
- `/sell/setup`: register claim, storage persistence status, and **"reset this device"** (blocked while anything is
  unsynced; type-to-confirm otherwise).
- `/sync` (app shell, owner/manager): failed sales (reason, payload summary, attempts, retry) · flags (negative stock,
  price differs, offline approvals, conflicts → resolve) · registers (last seen, pending, oldest). The dashboard banner
  comes from `register_sync_status`.
- PIN settings: cashiers can now set a PIN. Existing PIN holders get a one-time "enable offline PIN" prompt.
- Every string goes in `ar.json` + `en.json`. `CLAUDE.md` is updated: rules 7, 11 and 13 → offline notes, the schema
  table, a sync section, and Phase 4 marked done.

## 6. Tests

**pgTAP** (`11_offline.test.sql` + fixtures):
- pull cursor: rows from a transaction that commits late are still delivered; archives are included; paging by `(xid, id)`.
- proofs: a good proof works; wrong member, wrong total or a revoked key are refused; created_by = acting member; role limits use the acting member.
- history: a price within 30 days is accepted and flagged; an unknown price is refused.
- flags: negative stock, inactive item, late shift, receipt conflict suffix.
- held orders: RLS (select only); owner vs non-owner resume; approval proof; version conflict.
- devices: claim/force, `last_seq` recovery.
- failures: report/retry/resolve permissions.
- all new tables are in `tests.tenant_tables()` and in the isolation and tampering tests.

**Vitest** (fake-indexeddb):
- sync engine: ordering, backoff, `syncing` → `pending` after a crash, a permanent failure doesn't block later sales, open_shift rewrites shift_id.
- atomic sale tx and seq allocation.
- local catalog search and scale labels match the server vectors.
- keys: wrap/unwrap, HMAC vectors that match pgcrypto, local throttle.
- localStorage migration.

**Scripts:** `concurrency-complete-order.sh` extended to 10 parallel retries; a new `two-registers-offline.sh`.

**Playwright** (`tests/e2e/offline.spec.ts`, against `pnpm build && pnpm start` + local Supabase):
1. Offline sale → reload while offline → till loads, sale shows as pending → reconnect → one order, receipt number unchanged.
2. Kill the page during sync (abort the route after the request leaves) → reopen → one order, `replayed`.
3. Same sale replayed 10× (forced resends) → one order and one stock movement.
4. Two browser contexts on two registers, both offline, sell the same item → reconnect → both orders, negative stock flagged.
5. Price changed in the admin while the register is offline → offline sale at the old price → sync → old price recorded, `price_differs` flag.
6. Offline user switch with PIN + offline manager approval → synced with the right `created_by` and `discount_approved_by`.
7. Sign-out and reset are blocked while sales are pending.

## 7. Verification

1. `pnpm db:reset && pnpm test:db && pnpm db:types`, then `pnpm typecheck && pnpm lint && pnpm test && pnpm build`, then `pnpm test:e2e`.
2. Browser run-through with the built app in the Browser pane, as cashier and owner, in Arabic and English, at 1024×768:
   devtools offline, a full sale cycle, held orders, user switch, the sync issues page, the owner banner.
3. Independent code + security review (agents) before merge, with fixes. Then merge into `main` and push.

Out of scope: shift close/reconciliation, returns, voids, invitations (Phase 5); reports (6); email/push alerts; ESC/POS.
