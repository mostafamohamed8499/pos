# Phase 5 — Shifts, cash, returns, permissions

Status: **Approved (2026-10-29) and implemented (2026-10-31).** Deviations from this plan:
- Return lines name the sale's line by its number (`line`) as well as by `order_item_id`: a till returning a sale it
  hasn't synced never knew the server's ids.
- The shift close signature covers the register, not the shift id (the till re-points queued rows at the server's
  shift, as for sales).
- An exchange carries two signatures (its return and its sale), not one over both digests.
- A drawer counted by another cashier (the owner left) is recorded and flagged `closed_by_other`, not refused.
- Drawer events are one outbox row each, not batched (a refused event can't hold others back).
- Approval kinds are the permission keys themselves (plus `discount`, `variance`).
- Z-reports are numbered by the device per register (`…-Z000001`); a clash after a takeover takes the next number
  and is flagged, it never refuses a close. Cash slips print with auto-print on, else from the confirmation.
- X-report with `view_shift_totals = approve` asks a manager on the till; nothing is recorded on the server for it.
- After the independent reviews (2026-10-31): refund approvals bind the destination (cash/original) and exchange
  credit is never refunded as original cash; override approvals cover the price reduction; cashiers can't close,
  refund or move cash on another cashier's drawer except from that register's till; cashiers can't read payments;
  the return window can't be dodged with a backdated clock; dismissed exchanges write nothing; online approvals need
  an active approver; receipt photos only by whoever recorded the movement; the till re-points its own rows with
  the shift and never resurrects a closed one.
- Playwright covers the handover (`handover.spec.ts`) and the offline return, exchange and pending blind count
  (`shift-returns.spec.ts`).


## Context
Phase 4 left the till offline-first but thin on money control. A shift opens and the cashier can close it with a direct
UPDATE, nothing reconciles the drawer, returns have tables but no flow (and old direct-insert policies), every role
except "cashier discount limit" is hard-coded, and voids / no-sale opens leave no trace. Phase 5 makes the drawer
accountable and adds returns, all through the existing outbox, with authorization in the database.

Branch `phase-5-shifts-returns` from up-to-date `main`. This plan is copied to `docs/phase5-plan.md`.
No new dependency. The receipt barcode is a small in-house Code128 SVG.

Decisions (2026-10-29):
- **Handover count.** One shift = one cashier's drawer (`shifts.cashier_member_id`). Another cashier unlocking the till
  must count and hand over first. Owners and managers can unlock to approve, return or sell without a handover;
  their sales land on the open drawer with their own member id.
- **Over-return is refused.** The server never records more returned than sold. A late offline return that no longer
  fits becomes a sync failure that managers see. The cash already left, so it also shows in that shift's variance.
- **Three-state permissions:** `allow` / `approve` (manager PIN on the till) / `deny`.
- Member invitations wait for a later phase.

---

## 1. Online-only vs offline

| Action | Offline? | Why |
|---|---|---|
| Close shift, blind count, handover, variance approval by an enrolled approver | **Offline** (outbox `close_shift`) | The drawer is counted where it is. The server computes the authoritative expected cash at sync, after all earlier rows (strict outbox order). |
| X-report, Z-report print | **Offline** | Built from the till's own sales, returns and movements for the shift. One device holds the register. A "not synced yet" line prints while rows are pending. |
| Cash movements (pay-in, pay-out, expense) | **Offline** (outbox `cash_movement`) | Signed by the acting member. Above the limit, an enrolled approver signs it. |
| Receipt photo for a movement | **Queued** | Kept as a blob in Dexie and uploaded when online (`attach_cash_movement_photo`). The movement itself never waits for it. |
| Return / exchange of a sale **from this register** (synced or not) | **Offline** (outbox `return`, `exchange`) | The till has the sale (`sales`, 30 days). The return row sits behind the sale row in the outbox, so the server always sees the sale first. |
| Return of a sale from **another register / branch** | **Online only** | The till has no copy. `find_order_for_return` looks it up live and locks nothing until the return syncs. |
| No-receipt return, return after the window, refund above the role limit | Offline **up to the offline approval cap** (`max_offline_approval_amount`), online above it | Same rule as discounts in Phase 4: a till-signed approval is capped, and the server checks the PIN above that. |
| Voids (line, cart), no-sale, reprint, price override events | **Offline** (outbox `pos_events`, batched) | Logged as they happen and signed. |
| Permission matrix edit, shift/return settings | **Online only** | Owner config, a Server Action and RPC. Tills get it on the next pull. |
| Variance approved later (manager not at the till) | **Online only** | `/shifts/[id]`, server PIN check. |
| Loss-prevention view, audit viewer, `/shifts` list | **Online only** | Reports on server data. |

Permissions are checked by the server at sync against the **current** matrix. An offline action the matrix no longer
allows is refused (`not_permitted`), kept in `sync_failures`, and shown to managers. Changes are rare, and tills pull
every 30 s while online.

---

## 2. Permission model

### Table `role_permissions` (migration `…0017_permissions`)
One row per `(org_id, role)`, created for every org (backfilled and in `create_organization`). The `owner` row is
fixed at full rights: it can't be edited, so an owner can't lock themselves out.

| Column | Type | Cashier default | Manager default | Meaning |
|---|---|---|---|---|
| `max_discount_bp` | int 0–10000 | from `organizations.max_cashier_discount_bp` | 10000 | Above this → approval. Replaces the org column (migrated, then dropped). |
| `refund` | perm | approve | allow | Any return / refund |
| `refund_limit` | bigint | 0 | null (none) | With `allow`, refunds above this need approval |
| `return_no_receipt` | perm | approve | allow | No-receipt return, or after `return_window_days` |
| `void_line` | perm | allow | allow | Remove a line after it was added |
| `void_cart` | perm | approve | allow | Cancel a whole cart |
| `price_override` | perm | deny | allow | Change a line's unit price |
| `no_sale` | perm | approve | allow | Open the drawer without a sale |
| `reprint` | perm | allow | allow | Reprint a receipt |
| `view_shift_totals` | perm | deny | allow | X-report, expected cash. A cashier counting blind never sees it. |
| `cash_movement` | perm | allow | allow | Pay-in / pay-out / expense |
| `cash_movement_limit` | bigint | 20000 (200 EGP) | null | Above this → approval |

`perm` is the enum `public.permission_level ('allow','approve','deny')`.
Org settings (also in this migration): `shift_variance_threshold` (default 2000 = 20 EGP), `return_window_days`
(default 14).

### Enforcement
- `private.role_permission(org_id, role, key) → permission_level`. The role is `resolve_actor`'s role (the lower of
  the key's role and the member's role now), so a stale key never gains rights.
- `private.require_permission(org, role, key, approval jsonb, message, amount)`:
  - `allow` passes.
  - `deny` raises `not_permitted`.
  - `approve` needs either a till-signed approval (`verify_approval`, capped by the org offline limits) or an online
    `approval_id`. The approver's own role must be `allow` for that key, so a manager who lacks it can't approve it.
  - Every RPC below calls this. No UI check is trusted.
- RLS: `role_permissions` SELECT for org members. INSERT/UPDATE/DELETE revoked. `save_role_permissions(p_org, p_role,
  p_values)` is owner-only and audited.
- Approvals generalise: `request_discount_approval` becomes `request_approval(p_kind, p_subject, p_amount, approver,
  pin)`, which keeps the throttle (`check_approver_pin`). The old name stays as a wrapper. Signed messages are
  `approve|<kind>|<subject>|<amount>` with kinds `discount`, `variance`, `cash`, `refund`, `no_receipt`, `void_cart`,
  `no_sale`, `override`.
- The till gets the matrix in `pos_sync_pull` (`permissions`) and drives the UI from it. Dexie `config.permissions`.

### Owner screen `/settings/permissions`
```
 Permissions                                   [Save]
 ─────────────────────────────────────────────────────
                         Manager          Cashier
 Max discount            [100 %]          [10 %]
 Refunds                 (●Allow)          (○Allow ●Approve ○Never)
   …without approval up to  [—]           [0.00 EGP]
 No-receipt / late return  Allow          Approve
 Remove a line             Allow          Allow
 Cancel a cart             Allow          Approve
 Change a price            Allow          Never
 Open drawer (no sale)     Allow          Approve
 Reprint receipt           Allow          Allow
 See shift totals          Allow          Never
 Cash in / out             Allow          Allow
   …without approval up to  [—]           [200.00 EGP]
 ─────────────────────────────────────────────────────
 Shift variance needing approval  [20.00 EGP]
 Return window                    [14 days]
```
The owner column is shown read-only as "everything".

---

## 3. Shifts and cash (migration `…0018_shifts_cash`)

### Schema
- `shifts` adds `cashier_member_id` (the drawer owner, a composite FK to `org_members (id, org_id)`), `close_client_uuid`,
  `counted_breakdown jsonb` (`{"20000": 3, "50": 4, …}` piasters → count), `close_summary jsonb` (the server's
  snapshot: per-method totals, cash sales, refunds, movements, expected), `terminal_totals jsonb` (optional, typed by
  the cashier), `variance_status ('ok','approved','pending')`, `variance_approved_by`, `variance_approved_at`,
  `closed_offline`.
- `cash_movements` (new, append-only ledger): `id, org_id, store_id, register_id, shift_id, client_uuid unique,
  kind ('pay_in','pay_out','expense'), amount > 0, reason text (1–200), photo_path, created_by, acting member,
  approved_by, created_at`. Composite FKs. `prevent_delete` applies. UPDATE is allowed only for `photo_path`, from null,
  through the RPC.
- **No direct writes to shifts any more:** drop `shifts_insert` and `shifts_update`. `guard_shift_update` stays as a
  backstop. Only `open_shift` and `close_shift` write.

### Math (one formula, SQL `private.shift_totals(shift_id)` and TS `src/lib/shift-math.ts`, shared vectors)
```
cash_sales    = Σ payments.amount  where kind='sale'   and method='cash'   (amount is net of change)
cash_refunds  = Σ payments.amount  where kind='refund' and method='cash'
pay_ins       = Σ cash_movements.amount where kind='pay_in'
pay_outs      = Σ cash_movements.amount where kind in ('pay_out','expense')
expected_cash = opening_cash + cash_sales − cash_refunds + pay_ins − pay_outs
variance      = counted_cash − expected_cash          (bigint piasters; > 0 over, < 0 short)
counted_cash  = Σ denomination × count                 (denominations in piasters)
```
EGP denominations (`src/lib/denominations.ts`): notes 200, 100, 50, 20, 10, 5; coins 1, 0.50, 0.25 EGP.
`exchange` payments never touch the drawer (see §4). `expected_cash` may be negative (a drawer can be paid out more
than it took), so the `>= 0` check is dropped.

### RPCs
- `open_shift(…, p_cashier_member_id, p_proof)`: the acting member owns the drawer (signed like a sale).
- `close_shift(p jsonb)`: `{shift_id, close_client_uuid, counted_breakdown, terminal_totals?, acting member + proof,
  approval?, device_id, client_closed_at}`.
  - It is idempotent on `close_client_uuid` and locks the shift row.
  - It computes the totals and expected cash on the server, and stores `close_summary`, `expected_cash`,
    `counted_cash` and the variance.
  - If `|variance| > shift_variance_threshold`: a valid `variance` approval → `approved`, else `pending` (the shift
    still closes, and a sync flag `variance_pending` is raised).
  - The closer must be the drawer owner, or an owner/manager.
  - A shift already closed with another uuid → `already_closed`.
- `approve_shift_variance(shift_id, approver, pin)`: online, for `pending`.
- `record_cash_movement(p jsonb)`: signed, `require_permission('cash_movement', amount)`, idempotent, refuses a closed
  shift unless the device sold offline (flag `late_shift`, as for sales).
- `attach_cash_movement_photo(id, path)`: once, by the creator, path under `{org}/{store}/cash/{id}.webp` in a new
  private bucket `cash-receipts` (owners/managers read).
- `shift_report(shift_id)`: X/Z data for `/shifts/[id]`, gated by `view_shift_totals` or owner/manager.

### Till screens

**A. Close shift / handover (blind count)**, from the top bar "End shift", or forced when another cashier unlocks:
```
 ┌ Close drawer · Ahmed · R1 · opened 09:02 ───────────────────┐
 │ Count the cash in the drawer                                 │
 │  200 EGP  [ 3 ]   600.00      1 EGP    [ 12 ]   12.00        │
 │  100 EGP  [ 7 ]   700.00      0.50 EGP [  4 ]    2.00        │
 │   50 EGP  [ 2 ]   100.00      0.25 EGP [  0 ]    0.00        │
 │   20 EGP  [ 5 ]   100.00                                     │
 │   10 EGP  [ 8 ]    80.00                                     │
 │    5 EGP  [ 3 ]    15.00                                     │
 │                                  Counted   1,609.00 EGP      │
 │  (expected amount is not shown)                              │
 │                                   [Cancel]  [Next →]         │
 └──────────────────────────────────────────────────────────────┘
```
```
 ┌ Card & wallets · compare with the terminal ─────────────────┐
 │                 System        Terminal (optional)            │
 │  Card           2,340.00      [ 2,340.00 ]  ✓                │
 │  InstaPay         850.00      [          ]                   │
 │  Wallet           120.00      [          ]                   │
 │                                   [← Back]  [Close shift]    │
 └──────────────────────────────────────────────────────────────┘
```
If `|variance| > threshold`, the till never shows the amount. It shows this instead:
```
 ┌ Count doesn't match ────────────────────────────────────────┐
 │ Please count again.                     [Recount]            │
 │ (2nd time) A manager must approve this count.                │
 │   [Manager PIN]      [Close and leave for manager]           │
 └──────────────────────────────────────────────────────────────┘
```
The first mismatch asks for a recount. The second asks for an approver PIN (an enrolled till key, offline), or closes
the shift as `pending`. Then the Z-report prints and, on a handover, "Open drawer for <next cashier>" follows, with
opening cash pre-filled from the count (editable).

**B. X-report / Z-report (80 mm, `ReceiptPrinter`)**
```
        محمصة النخبة — Maadi
        X-REPORT (not closed)  |  Z-REPORT #MAIN-R1-Z0042
 Register R1   Cashier Ahmed
 Opened 29/10 09:02   Printed 29/10 17:40
 ───────────────────────────────
 Sales            42    6,215.50
 Returns           2     -180.00
 Discounts                -95.00
 ───────────────────────────────
 Cash             3,075.50
 Card             2,340.00
 InstaPay           850.00
 Wallet             120.00
 ───────────────────────────────
 Opening cash       500.00
 + Cash sales     3,075.50
 − Cash refunds    -180.00
 + Pay-ins          200.00
 − Pay-outs/exp.   -390.00
 = Expected       3,205.50
 Counted          3,200.00        (Z only)
 Variance            -5.50 SHORT  (Z only)
 Voids 3 · No-sale 1 · Overrides 0
 ** 2 items not synced yet **
```
The X-report is only shown with `view_shift_totals`. Z numbers come from the till. The server copy at `/shifts/[id]` is
authoritative, and it differs only when a forced takeover moved sales.

**C. Cash in / out dialog**: kind (pay-in, pay-out, expense), amount, reason (a few presets plus free text), "photo of
receipt" (camera/file, resized like product images), then the approver PIN if above the limit. A slip prints.

---

## 4. Returns and exchanges (migration `…0019_returns`)

### Schema
- `returns`:
  - `order_id` becomes nullable (no-receipt).
  - Add `receipt_number` (`{STORE}-{REGISTER}-R{seq:6}`, a device counter `returnSeq` in Dexie, unique per register),
    `order_client_uuid` (lets a till return a sale it hasn't synced), `kind ('return','exchange')`,
    `exchange_order_id`, `refund_method_mode ('original','cash')`, `no_receipt`, `late` (after window),
    `acting member`, `approved_by`.
  - Drop the old insert/update policies: SELECT only.
- `return_items`: `order_item_id` nullable (no-receipt: `variant_id` + catalog price), add `disposition ('restock',
  'damaged')` (replaces `restock bool`, migrated), `tax_amount`.
- `payments`: add enum value `exchange` (an internal tender: refund credit applied to the new sale; never cash).
- `sync_xid` on `return_items`, so tills pull returned quantities for their own recent sales.

### Refund amount (SQL `private.refund_line` = TS `src/lib/refund.ts`, shared vectors)
For order line L (sold `q_s`, net `line_total` after the line and order discount, tax included), returning `q`
(pieces or grams):
```
already_q  = Σ returned qty on L,  already_amt = Σ refunded amount on L
q ≤ q_s − already_q                       else 'over_return'
amount = (q = q_s − already_q) ? line_total − already_amt          -- last piece takes the remainder
                               : round_half_up(line_total × q / q_s)
```
So Σ refunds on a line never exceeds what was paid for it. The tax split uses the same rule on `tax_amount`.

### RPC `complete_return(p jsonb)`
`{client_uuid, order_client_uuid | receipt_number | null, lines[{order_item_id | variant_id, quantity, disposition}],
refund_mode, refunds[{method, amount}], acting member + proof, approval?, device_id, receipt_seq, client_created_at}`.
1. Lock the order row (`for update`) and resolve the actor. The order is found by `client_uuid` or receipt number,
   within the org. Another branch is fine if the actor has access to the returning branch.
2. Check permissions: `refund` with the amount (+`refund_limit`), `return_no_receipt` when there is no order or
   `now − completed_at > return_window_days`.
3. Per line: `over_return` check under the lock, then the amount via `refund_line`. `expected_total` must match
   (`totals_mismatch`, as for sales).
4. Refund tenders: `original` splits across the order's sale methods in proportion, capped per method by what was paid
   in it minus earlier refunds. `cash` puts everything in cash. Σ = total.
5. Write `returns`, `return_items`, refund `payments` (the shift is the returning till's open shift), and movements:
   `restock` → `type='return' +q`; `damaged` → `return +q` then `waste −q` with `reason_code='damaged'` (net 0,
   traceable). Raise `orders.returned_total`.
6. Idempotent on `client_uuid` with a `request_hash`, like `complete_order`.

### Exchange: `complete_exchange(p jsonb)` = `{return: {…}, sale: {…}}`, one transaction
Calls the return body, then `complete_order` with the sale payload, in the same transaction. The return's credit
`min(refund, new total)` becomes an `exchange` refund payment and an `exchange` sale payment of the same amount. The
difference is paid (new > old) or refunded (old > new) in real tenders. Either part failing raises, so nothing is
written. One outbox row (`exchange`), one signature over both digests.

### Till flow (`/sell`, new "Return" button, F7)
```
 [Return]
   │
   ├─ Scan receipt barcode / type receipt no. / search today's sales (local list)
   │     ├─ found on this till (synced or not) ──────────────┐
   │     ├─ not on this till → online lookup ─ offline? ─→ "Needs internet, or return without receipt"
   │     └─ not found → [Return without receipt] (perm return_no_receipt)
   │                                                         │
   ▼                                                         ▼
 ┌ Return · MAIN-R1-000123 · 27/10 · Ahmed ────────────────────────────┐
 │  Item                    Sold   Returned   Return now       Refund   │
 │  Cashews (weight)       750 g      0 g    [ 250 ] g   ☐Damaged  93.33│
 │  Coffee 250g pack        2 pc     1 pc    [   1 ] pc  ☑Damaged  80.00│
 │  Spice mix               1 pc     0 pc    [   0 ]               0.00 │
 │                                              Refund total   173.33   │
 │  Refund to:  (●) Original method (Card 100.00 · Cash 73.33)  (○) Cash│
 │  Late return (21 days) · needs manager                               │
 │        [Cancel]   [Exchange → add new items]   [Refund]              │
 └──────────────────────────────────────────────────────────────────────┘
   │ approval needed? → approver PIN (signed on till ≤ cap, else online)
   ▼
 Write locally in one Dexie transaction (return + outbox row + returnSeq++ + local stock)
   → print return receipt (RETURN, receipt no., original no., lines, refund per method, approver)
   → outbox syncs after the original sale's row
```
"Exchange" keeps the return lines as a credit at the top of a normal cart. The payment dialog shows "Credit −173.33"
and the remainder to pay or refund. Inputs cap at sold minus returned, using the local sales, local pending returns
and pulled `return_items`. The server re-checks.

---

## 5. Voids, no-sale, reprint, price override (migration `…0020_pos_events`)
- `pos_events` (append-only): `id, org_id, store_id, register_id, shift_id, client_uuid unique, kind ('void_line',
  'void_cart','no_sale','reprint','price_override'), member_id, approved_by, order_client_uuid, variant_id, quantity,
  amount, detail jsonb, client_at, created_at`. SELECT for owners/managers of the branch. Written only by
  `record_pos_events(p_events jsonb[])`, which is signed per event, checks permissions, and is idempotent per event.
- On the till:
  - **Line removal**: the `remove` action, or setting quantity lower than the quantity added, logs `void_line` with the
    line's value. Every removal is logged, mis-scans included, since an exemption would be the loophole.
  - **Cancel cart** logs `void_cart`.
  - **No-sale** is a button. It logs `no_sale` and will kick the drawer once ESC/POS exists (browser print can't today).
  - **Reprint** is in the sales list.
  - Events batch into one outbox row every few seconds, or on sale.
- **Price override**: a line can carry `price_override` (a new unit price / price per kg). `complete_order` v4 accepts
  it with `require_permission('price_override')`, stores `price_source='override'` and the catalog price in
  `order_items.catalog_unit_price`, and the signed `sale_digest` adds the override field (TS and SQL both change).
- **Discount limit**: `complete_order` v4 reads `role_permissions.max_discount_bp` for the actor's role. Owners have no
  limit. Managers are now limited too, if the owner sets it.
- **Shift ownership**: `complete_order` v4 refuses `drawer_handover` when a cashier who isn't the drawer owner sells
  online. Offline, the till enforces it and the server flags `other_cashier` instead of refusing (it already happened).

---

## 6. Loss prevention and audit (owner/manager, online)
- `/loss-prevention`: filters (date range, branch, register; URL params via `useUrlParams`).
  - One row per member: voids (lines/carts, count + value), refunds (count + amount), no-receipt/late returns,
    discounts (count + amount, above-limit approvals), no-sale opens, price overrides, shifts closed, net variance
    (over/short, count of pending approvals).
  - Click a member → a paged event list (50) linking to the order, return or shift.
  - RPC `loss_prevention_summary(p_org, p_from, p_to, p_store, p_register)` + `loss_prevention_events(…, p_member,
    p_kind, p_page)`, plpgsql, scoped to `user_store_ids('{owner,manager}')`.
- `/audit`: audit_log viewer.
  - Filters: date, actor, entity, action. Paged 50. Old/new JSON diff in a sheet.
  - `search_audit_log(…)`: owners see the whole org; managers see rows of their branches' entities (store_id in the row
    data) plus their own actions.
- `/shifts`: list (branch, register, cashier, status, variance badge) and `/shifts/[id]` (Z data from the server, the
  breakdown, approve pending variance with PIN).
- Sidebar adds Shifts, Loss prevention, Audit (owners/managers). Settings adds Permissions (owner).

---

## 7. Till changes (`src/features/pos/`)
- `offline/db.ts` v2:
  - New tables: `returns` (key clientUuid), `cashMovements`, `events`, `attachments` (photo blobs), `returnedQty`
    (orderItemId → qty, amount, from pull).
  - `config` gains `permissions`, `shiftVarianceThreshold`, `returnWindowDays`, `shift.cashierMemberId`.
  - `counter` gains `returnSeq` and `zSeq`.
- `offline/outbox.ts`: `queueCloseShift`, `queueCashMovement`, `queueReturn`, `queueExchange`, `queueEvents`. Each is
  one Dexie transaction, the same pattern as `queueSale`.
- `offline/sync-engine.ts`: dispatch for the new kinds. `return` / `exchange` rows referencing a pending `open_shift`
  are re-pointed like sales. Attachments upload after their movement has synced.
- `offline/transport.ts`: the new RPC calls. `offline/pull.ts`: the permissions, settings and returned quantities.
- New: `components/close-shift/*` (count, terminal, mismatch, handover), `components/return/*`,
  `components/cash-movement-dialog.tsx`, `components/shift-report.tsx` + `receipt/shift-report-view.tsx`,
  `receipt/return-receipt-view.tsx`, `receipt/barcode.tsx` (Code128 of the receipt number, printed on every receipt).
- `lock-screen.tsx`: a cashier who isn't the drawer owner gets the handover flow.
- `src/lib/permissions.ts`: TS `can(perms, role, key, amount) → 'allow'|'approve'|'deny'`, mirroring SQL.
- Messages: every string in `ar.json` + `en.json`. Western digits, `formatEgp`.

---

## 8. Migrations (new files only)
1. `20261031000017_permissions.sql`: enum, `role_permissions` + backfill + `create_organization` update, org settings,
   `private.role_permission` / `require_permission`, `request_approval`, `save_role_permissions`, RLS.
2. `20261031000018_shifts_cash.sql`: shift columns, `cash_movements`, `shift_totals`, `open_shift` v3, `close_shift`,
   `approve_shift_variance`, `record_cash_movement`, photo bucket, drop direct shift policies.
3. `20261031000019_returns.sql`: return schema changes, `exchange` tender, `refund_line`, `complete_return`,
   `complete_exchange`, `find_order_for_return`, `sync_xid` on `return_items`.
4. `20261031000020_pos_events.sql`: `pos_events`, `record_pos_events`, `complete_order` v4 (role discount limit, price
   override, drawer owner), `pos_sync_pull` v2, loss-prevention and audit RPCs, drop
   `organizations.max_cashier_discount_bp`.

Each one: RLS + forced + policy, `protect_identity_columns`, `prevent_delete` on ledgers, new tenant tables added to
`tests.tenant_tables()`, `pnpm db:reset && pnpm test:db && pnpm db:types`. CLAUDE.md is updated (rules 11/13, schema
table, the offline section, roles).

---

## 9. Tests
**pgTAP `12_shifts_cash.test.sql`, `13_returns.test.sql`, `14_permissions.test.sql`** (+ isolation, roles and tampering
for each new table):
- **Variance math in piasters**:
  - Opening 50000 + cash sales (change excluded) − cash refunds + pay-in − pay-out − expense = `expected_cash`, exactly.
  - Variance over, short and zero.
  - Card/exchange payments ignored.
  - A drawer paid out below zero.
  - A breakdown with 25-piaster coins.
  - The same vectors run in Vitest against `shift-math.ts`.
- **Returning more than sold**:
  - Over by 1 g / 1 piece → `over_return`.
  - Two partial returns that sum exactly → OK, and Σ refund = `line_total` (remainder rule).
  - A third return → refused.
  - Two concurrent `complete_return` on one line (script like `concurrency-complete-order.sh`) → one succeeds.
- **Return of an offline sale not yet synced**:
  - pgTAP: `complete_return` with `order_client_uuid` of an unknown order → `order_not_found` (retryable). The same
    call after `complete_order` → OK.
  - Vitest: a sale is queued, then a return. The engine sends the sale first. A failed sale holds the return (it waits,
    is reported, and is never sent before the sale).
  - E2E (offline): sell, return offline, go online, both synced, stock and refund right.
- **Permission enforced at DB level**:
  - A cashier with `refund=deny` calling `complete_return` directly → `not_permitted`.
  - `approve` without an approval → `approval_required`. With a forged proof → `bad_proof`.
  - A manager approving a key the manager role lacks → refused.
  - Direct INSERT into `returns`, `cash_movements`, `pos_events`, `shifts` → RLS denies.
  - A manager calling `save_role_permissions` → refused. Editing the owner row → refused.
  - A cashier closing someone else's drawer → refused.
  - `max_discount_bp` per role used by `complete_order`.
  - A revoked or demoted key gets the lower role.
- **Exchange atomicity**:
  - The sale part fails (`totals_mismatch`, `price_unknown`) → no `returns`, `return_items`, `payments`,
    `inventory_movements` or `orders` rows, and the counters are unchanged.
  - The return part fails (`over_return`) → no order.
  - A replay returns the first result.
  - Σ exchange tenders balance.
- Idempotency of `close_shift`, `record_cash_movement`, `record_pos_events`. A late sale on a closed shift is flagged.

**Vitest**: `shift-math`, `refund` (shared vectors with SQL), `permissions.can`, denominations, Code128 encoder, the
outbox ordering and re-pointing for the new kinds (fake-indexeddb), the blind-count UI never rendering the expected
amount.

**Playwright** (`tests/e2e/shift-returns.spec.ts`, offline): close with a mismatch → recount → pending. Handover to a
second cashier. Return + exchange offline, then sync.

**Gate**: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:db && pnpm build && pnpm test:e2e`, a browser run in
Arabic (RTL) and English, an independent review (code-reviewer + security-reviewer), then merge to `main` and push.

## 10. Not in this phase
Member invitations, ESC/POS drawer kick (no-sale is logged now), voiding a completed sale (use a full return),
reports/dashboard (Phase 6), Paymob (Phase 7).
