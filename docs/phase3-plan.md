# Phase 3 — POS sell screen (plan for approval)

Status: **Approved (2026-10-27) and implemented (2026-10-29).** Deviations from this draft:
- Price-embedded scale labels: the "stale label" check was dropped. Grams are derived from the printed price, so the
  printed price always matches its own grams within half a gram; a stale price can't be detected. The printed price is charged.
- `open_shift`, `pos_find_code` etc. as planned; the sell screen renders in the browser only (cart/held orders in localStorage).
- Receipt printing uses a CSS named page (`@page receipt`) without a fixed `size`, so the printer driver's roll width applies.
- `complete_order` payload checks are null-safe (a missing `lines`/`expected_total` used to slip through; caught by tests).
- Independent code + security review (2026-10-29), fixed in `…0013_pos_hardening` and the client:
  - a device `receipt_seq` could overflow/truncate a register's numbering → bounded window, untruncated numbers;
  - an edited cart reusing a completed key was silently replayed → `request_hash` + `replay_mismatch` (earlier receipt shown, cart re-keyed);
  - PIN lockout reset itself every 15 min → growing backoff, per-cashier hourly cap, audited failures;
  - owners/managers could still UPDATE completed sales → update policies dropped;
  - scale PLUs could not be set in the app → PLU field in the product form + `save_product`;
  - price-label grams follow a price change; tax changes refresh the cart; scans are swallowed in the payment dialog;
    cash more than 2,000 EGP over due is refused; reprints read the tax mode from the order; approvers never shown by email.
- Before merge (2026-10-29, `…0014_pos_tills`): PLU column in import/export; carts belong to the signed-in user
  (auto-park on sign-out / user switch, held orders show who parked them, resuming another user's needs a manager PIN and is
  audited); one active POS tab per register (Web Locks, "use here instead" takeover); weight labels recommended in settings.

## Context
Phases 1–2 shipped the schema, RLS, catalog and inventory. Shops still can't sell. Phase 3 adds the cashier
flow: pick a register, open a shift, build a cart (unit + weight + scale labels), take split payments,
complete the sale atomically in one RPC, and print an 80 mm Arabic receipt. Phase 4 (offline) must later
call the **same** `complete_order` RPC, so the payload is self-contained and idempotent on `client_uuid`.

Branch: `phase-3-sell-screen` from up-to-date `main`. Plan doc copied to `docs/phase3-plan.md`.

Decisions taken (2026-10-27): receipt numbers are **per register** (`MAIN-R1-000123`, counter in DB, Phase 4
devices may pass their own seq) · parked orders live **on the device** (localStorage) · discount approval =
**pick manager + PIN** · price-embedded scale labels charge **the label price** (validated within ½ gram).

---

## 1. Screens (Arabic RTL, Western digits, tablet-first 768–1366 px, touch targets ≥ 44 px)

### 1.1 `/sell/setup` — register setup (first run on a device)
Pick branch (stores the user can access) → pick register (owners/managers can add one: name + code).
Saved in a 1-year `pos_register` cookie (device-local; the server page needs it to load the shift).

### 1.2 Open shift (shown by `/sell` when the register has no open shift)
Card: "الوردية مغلقة" · opening cash input (EGP) · [فتح الوردية]. Calls `open_shift` (idempotent).
If a shift is already open on that register (another cashier), selling continues under it; the top bar
shows who opened it. Closing/reconciliation is Phase 5.

### 1.3 `/sell` — sell screen, landscape tablet / desktop (cart on the start side = right in Arabic)
```
┌───────────────────────────────────────────────────────────────────────────────┐
│ ← لوحة التحكم │ فرع المعادي · كاشير 1 │ وردية: أحمد 09:12 │ [إيصالات] EN  ⏻ │  top bar (no sidebar)
├───────────────────────────────┬───────────────────────────────────────────────┤
│ الطلب الحالي     [👤 عميل +]   │ [🔍 اسم / SKU / باركود               F2]      │
│ ───────────────────────────── │ [الكل][مكسرات][توابل][بن][حلويات] …  (scroll) │
│ لوز                    120.00 │ ┌───────┐┌───────┐┌───────┐┌───────┐┌───────┐ │
│   250 جم × 480.00/كجم   ✎  ✕  │ │ [img] ││ [img] ││ [img] ││ [img] ││ [img] │ │
│ بيبسي        [−] 3 [+]  30.00 │ │ لوز    ││ كاجو   ││ فستق   ││ كمون   ││ بيبسي  │ │
│   خصم 10%               −3.00 │ │480/كجم ││620/كجم ││950/كجم ││300/كجم ││10.00  │ │
│ …                             │ │ ⚖      ││ ⚖      ││ ⚖ قليل ││ ⚖      ││ 24    │ │
│ ───────────────────────────── │ └───────┘└───────┘└───────┘└───────┘└───────┘ │
│ المجموع              150.00   │ …  (variant tiles, infinite scroll, 50/page)  │
│ خصم الطلب [٪ | ج.م]   −7.00   │                                               │
│ الإجمالي             143.00   │                                               │
│ [تعليق F4] [المعلقة (2)] [جديد F8]                                            │
│ [        دفع 143.00   F9     ]│                                               │
└───────────────────────────────┴───────────────────────────────────────────────┘
```
Portrait tablet / phone: search + category chips on top, grid fills the screen, a sticky bottom bar
"3 أصناف · 143.00 [السلة] [دفع]" opens the cart as a sheet.

- **Tiles** are variants (a product with 2 roasts = 2 tiles), show price, ⚖ for weight, stock badge
  (reuses `components/data/stock-badge.tsx`). Tap unit item → +1 (same variant merges into one line).
  Tap weight item → weight dialog.
- **Search** is debounced; Enter in the search box tries an exact code match first (barcode/SKU/scale label).
- **Line tap** opens the line editor: qty stepper / weight, line discount (٪ or ج.م), remove.
- **Weight dialog:** product + price/kg, input with [جم | كجم] toggle, presets 125 / 250 / 500 g / 1 kg,
  on-screen keypad, live line total. Uses `parseQuantity` / `formatWeight`.
- **Discount above the cashier limit** → approval dialog: choose owner/manager (those with a PIN and access
  to this branch) → PIN keypad → approval bound to this cart. Owners/managers never need one.
- **Customer picker** (sheet): search by phone/name, or quick add (name + phone, Egyptian mobile normalised).
- **Parked orders** (sheet): list with time, item count, total; resume / discard. Stored per register in
  localStorage with the cart's `client_uuid`, so a resumed cart keeps its idempotency key.
- **Receipts sheet:** last 20 receipts of this register (today first) → view / reprint.

### 1.4 Payment dialog
```
 الإجمالي 143.00 ج.م                         المتبقي 43.00
 [ نقدي ] [ بطاقة ] [ إنستاباي ] [ محفظة ]
 المبلغ [ 100.00 ]     سريع: [المتبقي] [150] [200] [500]
 المرجع (اختياري، لغير النقدي) [______]
 ┌ المدفوعات ───────────────────────────┐
 │ نقدي   100.00   (مدفوع 200 · باقي 100) ✕│
 └──────────────────────────────────────┘
 الباقي للعميل: 100.00
 [          إتمام البيع   Enter          ]
```
Split tender: add payments until remaining = 0. Only cash may exceed what's due (change). Non-cash is
capped at the remaining amount. On success: receipt preview + auto-print (toggle remembered on the device),
cart clears, focus returns to search. On a network error the same `client_uuid` is retried — never a duplicate.

### 1.5 Receipt (80 mm, Arabic)
```
        محمصة النخبة
     فرع المعادي · 0225xxxxxx
  [receipt_header of the store]
 ─────────────────────────────
 إيصال: MAIN-R1-000123
 2026-10-28 14:05 · كاشير 1 · أحمد
 العميل: محمد 01012345678
 ─────────────────────────────
 لوز
   0.250 كجم × 480.00        120.00
 بيبسي
   3 × 10.00                  30.00
   خصم                        −3.00
 ─────────────────────────────
 المجموع                     150.00
 الخصم                        −7.00
 الإجمالي                    143.00
 نقدي                        200.00
 الباقي                       57.00
 ─────────────────────────────
  [receipt_footer of the store]
```
`@page { size: 80mm auto; margin: 0 }`, rendered into a print-only portal, printed with `window.print()`.

### 1.6 `/settings/pos` (in the normal app shell, sidebar link)
Owner: max cashier discount (%). Owner/manager: scale label format of the active branch. Owner/manager:
set my approval PIN (4–6 digits).

### 1.7 Keyboard shortcuts (desktop)
`F2` or `/` search · `F4` park · `F8` new order (confirms if cart not empty) · `F9` pay · `Enter` in
payment = complete · `+`/`−` qty of selected line · `Delete` remove selected line · `↑/↓` select line ·
`Esc` close dialog · `?` shortcuts help. Shown as hints on buttons (hidden on touch-only devices).

### 1.8 Barcode scanner (keyboard wedge, anywhere on the screen)
Capture-phase `keydown` listener. A burst of ≥ 6 printable chars with < 35 ms between keys, ended by Enter,
is a scan: Enter is swallowed and, if focus was in an input, the burst chars are removed from it. Scans are
ignored while the payment/approval PIN dialogs are open. The detector is a pure function (unit-tested);
the hook just wires it. Scan → scale label? → parse → PLU lookup; else exact barcode/SKU lookup; not found
→ toast with the code.

---

## 2. Database — migration `supabase/migrations/20261029000012_pos.sql`

### 2.1 Schema changes
- `organizations.max_cashier_discount_bp integer not null default 1000 check (0..10000)` (owner-only via existing policy).
- `stores.scale_barcode jsonb not null default '{"prefixes":["20",…,"28"],"plu_length":5,"value":"weight"}'`,
  checked by `private.valid_scale_format()`: prefixes 1–2 digits each, `plu_length` 4–6,
  value digits = 12 − prefix − plu ≥ 4, `value` ∈ `weight` (grams) | `price` (piasters). Managers edit via
  the existing `stores_update` policy.
- `orders`: `receipt_seq bigint not null`, `order_discount_amount bigint not null default 0`,
  `discount_approved_by uuid references auth.users`, unique `(register_id, receipt_seq)`.
- `order_items`: `order_discount_share bigint not null default 0`, `price_source text not null default 'catalog'
  check in ('catalog','scale_label')`, `scale_barcode text`. (`discount_amount` = line discount + share.)
- `register_counters (register_id pk, store_id, org_id, last_seq bigint)` — composite FK `(register_id, store_id)`;
  select-only policy; written only by `complete_order`.
- `member_pins (member_id pk, org_id, pin_hash, failed_attempts, locked_until, updated_at)` — bcrypt via
  `extensions.crypt`; own-row select policy with a **column grant that excludes `pin_hash`**; no write policies.
  Not audited (would log the hash).
- `discount_approvals (id, org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount,
  expires_at, used_at, created_at)` — select by store members; no write policies.
- **RLS tightening:** drop `orders_insert`, `order_items_insert`, `payments_insert`. Sales are written only by
  `complete_order` (parked carts are local, so nothing needs direct inserts). Update CLAUDE.md rule 11.
- New tables get RLS + forced RLS, `protect_identity_columns`, and are added to `tests.tenant_tables()`.

### 2.2 `public.complete_order(p_order jsonb) returns jsonb` (security definer, `search_path=''`)
Payload (one JSON so Phase 4 can queue it verbatim):
```json
{
  "client_uuid": "uuid", "store_id": "uuid", "register_id": "uuid", "shift_id": "uuid",
  "customer_id": null, "note": null, "client_created_at": "2026-10-28T14:05:00+02:00",
  "receipt_seq": null,                        // Phase 4: device-assigned seq; null = server assigns
  "order_discount": { "kind": "percent", "value": 500 } | { "kind": "amount", "value": 1000 } | null,
  "approval_id": null,
  "lines": [
    { "variant_id": "uuid", "quantity": 250, "unit_price": 48000,
      "discount": { "kind": "percent", "value": 1000 } | null,
      "scale_barcode": null }                 // label lines: barcode only; server re-parses it
  ],
  "payments": [ { "client_uuid": "uuid", "method": "cash", "amount": 14300, "tendered": 20000, "reference": null } ],
  "expected_total": 14300
}
```
Returns `{ order_id, receipt_number, total, paid_total, change_due, completed_at, replayed }`.

Steps, in one transaction:
1. `auth.uid()` required. Shape checks (types, 1–200 lines, 0–10 payments, note ≤ 500).
2. **Access:** store ∈ `private.user_store_ids()` and active; register belongs to store and is active.
   (Super admins have no store membership → refused: they never write sales.)
3. **Idempotency:** `pg_advisory_xact_lock(hashtextextended('complete_order:'||client_uuid,0))`, then look up
   `orders.client_uuid` **within this org**. Found with same store + register → return the stored result with
   `replayed: true` (no new rows, no seq consumed, approval not re-checked). Found elsewhere, or a
   `unique_violation` because another org used the key → `duplicate_request` (reveals nothing).
4. **Shift:** `shift_id` must be the **open** shift of this register.
5. **Customer** (optional) must be in the org and active.
6. **Lines:** load variant + product (same org, both active). `sell_by` from the variant. Unit qty = whole pieces
   ≥ 1; weight qty = grams 1…1,000,000. `unit_price` must equal the current `price` / `price_per_kg`, else
   `price_changed` (client refreshes the cart). Scale lines: barcode re-parsed with the store's format in SQL
   (`private.parse_scale_barcode`, check digit verified), PLU must map to that variant; weight labels set
   `quantity` = label grams; price labels set gross = label price and grams = round(price×1000/ppk), refused
   (`scale_price_stale`) if |label − round_half_up(g×ppk/1000)| > ceil(ppk/2000).
7. **Pricing** (`private.price_lines`, mirrored by `src/lib/pricing.ts`, identical test vectors):
   - gross: unit `qty × price`; weight `round_half_up(g × ppk / 1000)`; label: label price.
   - line discount: amount → `min(value, gross)`; percent (bp) → `round_half_up(gross × bp / 10000)`.
   - order discount on Σnet: amount capped at Σnet, or percent rounded half-up; **allocated to lines
     proportionally to net, largest remainder** (ties by line order) so Σshares = order discount exactly
     (returns in Phase 5 can refund per line).
   - tax per line (`tax_rate_bp`, 0 by default): inclusive → `round(net×bp/(10000+bp))`; exclusive → added.
   - `subtotal` = Σgross, `discount_total` = Σline discounts + order discount, `total` = Σline_total.
   - `expected_total` ≠ server total → `totals_mismatch` (with server values in `detail`).
8. **Discount limit:** if the caller is a cashier (not owner/manager in the org) and
   `discount_total × 10000 > subtotal × max_cashier_discount_bp` → requires `approval_id`: same org/store,
   `requested_by = auth.uid()`, `order_client_uuid = client_uuid`, unused, not expired (10 min),
   `approved_amount ≥ discount_total`. Marks it used; sets `discount_approved_by`.
9. **Payments:** methods `cash|card|instapay|wallet`; `amount > 0`; non-cash: no tendered; cash: `tendered ≥ amount`
   (defaults to amount). Σamount must equal `total` (`payment_mismatch`); total 0 ⇒ no payments.
   `change_due` = Σ(tendered − amount). `paid_total` = total.
10. **Receipt number:** upsert + `select … for update` on `register_counters`. `receipt_seq` null → `last_seq+1`;
    given → must be > 0, `last_seq = greatest(last_seq, seq)`. Number = `{store.code}-{register.code}-{lpad(seq,6,'0')}`.
    Collision → `receipt_number_taken`.
11. Insert `orders` (`status='completed'`, `completed_at=now()`), `order_items` (snapshots: names, sku, sell_by,
    unit price, unit cost, tax rate), `payments` (with `shift_id`).
12. **Stock:** for `track_inventory` variants, one `sale` movement per variant (`qty_delta = −Σqty`,
    `unit_cost` = variant cost, `order_id`), inserted **ordered by variant_id** so concurrent sales lock
    `inventory_levels` rows in the same order (no deadlocks). Negative stock allowed.

Errors use `raise … using errcode, hint = '<key>'`; the client maps hints to `messages/*.json` keys.

### 2.3 Other RPCs (all security definer unless noted, `revoke … from public, anon`)
- `open_shift(p_register_id, p_opening_cash, p_client_uuid) returns uuid` — idempotent on client_uuid; returns the
  already-open shift of that register instead of failing.
- `pos_variants(p_store_id, p_query, p_category_id, p_limit, p_offset)` — **invoker**, plpgsql like
  `search_products`; flat active variants + product name/image + price + on_hand + total_count.
- `pos_find_code(p_store_id, p_code)` — invoker; exact barcode, else SKU, else scale label (parsed in SQL with
  the store format) → variant row + parsed grams/price.
- `pos_approvers(p_store_id)` — owners/managers (active, access to the branch, PIN set): member id + name.
- `request_discount_approval(p_store_id, p_order_client_uuid, p_approver_member_id, p_pin, p_amount) returns jsonb`
  — **returns** `{ok:false, reason}` on a wrong PIN (no exception, so the failure counter commits); 5 failures
  lock that PIN for 15 min. Approver must be an active owner/manager with access to the branch.
- `set_my_pin(p_org_id, p_pin)` — owners/managers only, 4–6 digits, rejects trivial PINs (`0000`, `1234`…).

---

## 3. App code

```
src/lib/pricing.ts            price lines / allocate order discount / tax — mirrors private.price_lines
src/lib/scale-barcode.ts      parse EAN-13 scale labels with a store format (mirrors SQL)
src/lib/phone.ts              Egyptian mobile normalisation for customers
src/app/(pos)/layout.tsx      full-screen POS shell (requireAppContext, no sidebar)
src/app/(pos)/sell/page.tsx   server: register cookie → shift → <SellScreen/> or <OpenShiftCard/>
src/app/(pos)/sell/setup/page.tsx
src/app/(app)/settings/pos/page.tsx
src/features/pos/
  actions.ts                  Server Actions: setRegister, createRegister, openShift, addCustomer,
                              savePosSettings, setMyPin (ActionResult + translation keys, zod)
  schemas.ts
  api.ts                      browser-client calls: pos_variants, pos_find_code, complete_order,
                              approvals (rapid reads + the RPC Phase 4 will call; RLS/definer applies)
  cart/cart-reducer.ts        pure reducer (add/merge, qty, weight, discounts, customer, clear, resume)
  cart/use-cart.ts
  parked.ts                   localStorage per register (try/catch, versioned)
  scanner.ts                  pure burst detector + useBarcodeScanner hook
  shortcuts.ts                useShortcuts
  receipt/receipt-data.ts     order rows → ReceiptData (pure)
  receipt/receipt-view.tsx    80 mm HTML receipt
  receipt/printer.ts          interface ReceiptPrinter { print(data); openDrawer?() } + BrowserPrinter.
                              ESC/POS-over-WebUSB adds a second implementation later (Arabic → raster).
  components/                 sell-screen, product-grid, category-chips, cart-panel, cart-line,
                              line-editor, weight-dialog, discount-dialog, approval-dialog, payment-dialog,
                              customer-picker, parked-sheet, receipts-sheet, open-shift-card,
                              register-setup, shortcuts-help, pos-settings-form
```
- Reuse: `parseEgp`/`formatEgp`/`roundHalfUp` (`src/lib/money.ts`), `weightLineTotal`/`formatWeight`
  (`src/lib/weight.ts`), `parseQuantity`/`formatQuantity` (`src/lib/quantity.ts`), `gtinCheckDigit`
  (`src/lib/barcode.ts`), `normalizeNumberInput`, `formatDateTime`, `StockBadge`, `ActionResult`, shadcn
  dialog/sheet/tabs. Images via the existing public bucket URL helper (`features/catalog/images.ts`).
- Sidebar gets "البيع" (all roles) and "إعدادات نقطة البيع" (owner/manager). All strings in `ar.json` + `en.json`.
- `pnpm db:types` after the migration. CLAUDE.md updated (schema table, rule 11, sales RPC, scale format, PINs).
- No new runtime dependencies.

---

## 4. Tests

**pgTAP `supabase/tests/09_sales.test.sql`** (+ fixture updates, and `03_roles`/`07_tampering` adjusted for
the dropped insert policies):
- Happy path (unit + weight + split cash/card): rows in orders/items/payments/movements, `inventory_levels`
  decremented, receipts `…-000001`, `…-000002`.
- **Idempotency:** replay → same order_id, `replayed=true`, row counts, stock and counter unchanged; replay with
  another store/register → `duplicate_request`; key already used by org B → `duplicate_request` with no data.
- **Totals/rounding in piasters** (same vectors as Vitest): half-up weight cases (e.g. 125 g × 4,004 → 501),
  percent discounts, order-discount allocation with remainders summing exactly, 100 % discount (total 0, no
  payments), inclusive/exclusive tax, `expected_total` mismatch, `price_changed`.
- **Stock:** negative stock allowed, same variant twice → one aggregated movement, `track_inventory=false` → none.
- **Payments:** sum ≠ total, non-cash over total, tendered < amount, change computed, method `other` refused.
- **Scale labels:** weight label, price label within tolerance, stale price refused, wrong PLU/variant, bad check
  digit, store-specific format (prefix `2`, PLU 6).
- **receipt_seq** given (Phase 4 path) → used and counter bumped; duplicate seq → `receipt_number_taken`.
- **Shift/register:** no open shift, closed shift, other register's shift, register of another store, inactive variant/product/customer.
- **Discount approval:** cashier within limit OK; above → refused; with approval OK and consumed; reuse, expired,
  other order uuid, amount too small refused; wrong PIN counts, lock after 5; approver without branch access refused;
  owner/manager need none.
- **RLS:** cashier can't insert orders/items/payments directly; cashier A1 can't sell in A2; org B can't touch org A;
  anon can't execute; super admin can read but `complete_order` refuses; `pin_hash` unreadable by anyone (incl. self);
  new tables isolated (`00_rls_coverage` + `01_tenant_isolation` via fixtures); `open_shift` idempotent and one per register.

**Vitest** (`tests/unit/`): `pricing.test.ts` (shared vectors), `scale-barcode.test.ts`, `cart-reducer.test.ts`,
`scanner.test.ts`, `payments.test.ts` (remaining/change/caps), `receipt-data.test.ts`, `phone.test.ts`.

**Perf:** extend `supabase/scripts/` with a `complete_order` timing (50 lines) target < 100 ms, and a two-session
concurrency script (same `client_uuid` from two connections → one order).

---

## 5. Verification
1. `pnpm db:reset && pnpm test:db && pnpm db:types`, then `pnpm typecheck && pnpm lint && pnpm test && pnpm build`.
2. Browser run-through (`preview_start`) as `cashier@demo.test` at 1024×768 and 768×1024, then owner:
   register setup → open shift → tap/weigh/scan (synthetic fast keydown bursts, incl. a scale label) →
   line + order discount → over-limit approval with manager PIN → park/resume → split cash + card → receipt
   print preview → reprint from receipts sheet → check stock dropped on `/inventory`. Retry with the same
   `client_uuid` (devtools offline toggle mid-submit) → still one order. Arabic + English, keyboard shortcuts.
3. Independent review pass (code-reviewer + security-reviewer agents) before merging; fix findings.
4. Merge `phase-3-sell-screen` → `main`, push `main` (per CLAUDE.md git workflow) only after all checks pass.

Out of scope (later phases): offline/IndexedDB catalog and queue (4), shift close/reconciliation, returns, voids,
invitations (5), reports (6), ESC/POS driver + drawer kick implementation (interface only now), ETA (9).
Phase 4 open points noted for later: offline price policy (device price vs catalog), offline approvals, closed-shift sync.
