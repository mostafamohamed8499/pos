# Phase 7 — Subscription billing + super admin panel (no gateway yet)

Status: **Approved and implemented (2026-11-02).** Deviations from this plan:
- Grace/restriction dates aren't stored columns: `private.subscription_state` derives them; `billing_tick` only persists
  `status` (for listings) and queues emails.
- Receipts are uploaded as is (photo or PDF, 5 MB), not resized: resizing would change the bytes the server hashes.
- Feature flag `reports_export` is a UI gate (exports are built in the browser); `loss_prevention` is enforced in the RPCs.
- Restricted orgs: growth is blocked by triggers on the tables (every path), not inside each RPC.
- The till lets the sale in progress finish by the time its first line went in (`firstLineAt`), not by when the cart
  was created.
- Refunds are recorded (`admin_refund_payment`, status `refunded`); no credit-note document yet.
- No concurrency script: the double/concurrent approval is serialized by the payment row lock and covered in pgTAP.
## Context
Every org gets a `trialing` subscription at onboarding (`create_organization`), and `plans.limits` already cap staff
and registers (`private.plan_limit` + triggers in `…0021_staff`). Nothing else exists: no way to pay, no lifecycle
after the trial, no super admin UI (super admins only have RLS reads + direct writes to `plans`/`subscriptions`).
Phase 7 lets owners pay by manual transfer (InstaPay / wallet / bank) with a receipt the super admin approves, runs
the lifecycle trialing → active → past_due (7-day grace) → restricted → canceled without ever cutting a till off
mid-day, and gives the platform a separate MFA-protected admin panel. Paymob comes later as a third provider
behind the same interface.

Branch `phase-7-billing` from up-to-date `main`; plan copied to `docs/phase7-plan.md`; CLAUDE.md updated at the end.
**No new dependency** (PDF = print view, TOTP for e2e computed with Node `crypto`).

Decisions (2026-11-02, user):
- **Invoices = A4 print view** ("Save as PDF"), like Phase 6 reports. Invoice data is frozen in the DB at approval.
- **Late sales are accepted + flagged**: a sale (or shift) an offline till rang up after restriction is stored and
  flagged `billing_restricted`; the till is what blocks new sales.
- **Scheduler = lazy status + cron route**: the effective status is computed from dates on every read (never stale);
  `/api/billing/cron` (Bearer `CRON_SECRET`, hourly from the host's cron) persists transitions, applies due
  downgrades, queues and sends emails.
- **Feature flags**: editable per plan; only `reports_export` and `loss_prevention` are gated now, on for all three
  plans by default (no behaviour change until the super admin edits a plan).

Deviation from my question's wording: the server will **not** refuse `open_shift` while restricted. `open_shift`
reaches the server through the till's outbox, so refusing it would strand that shift's sales. It is accepted and
flagged like sales; the hard server-side blocks are on growth actions (below).

## 1. Shared math (SQL = TS, same vectors)
`src/lib/billing.ts` ↔ `private.prorate` / `private.billing_amounts`, vectors shared by `tests/unit/billing.test.ts`
and `supabase/tests/19_billing.test.sql` (pattern of `pricing.ts`).
- Prices in piasters: `plans.price_monthly`, new `plans.price_yearly`.
- **Upgrade, same interval, during a paid period**: `days_left = ceil((period_end − now) / 1 day)`,
  `days_total = period days`; `charge = round_half_up((new − old) × days_left / days_total)`; period end unchanged.
- **Upgrade with interval change (month → year)**: new period starts at approval;
  `credit = round_half_up(old × days_left / days_total)`; `charge = max(0, new − credit)`.
- **From trial / past_due / restricted**: no proration, full price, new period from approval (or from the old
  period end if still inside grace, so a late payer doesn't gain days).
- Discount (super-admin `discount_bp`, until a date) applies to the charge; then
  `vat = round_half_up(subtotal × vat_bp / 10000)`, `total = subtotal + vat`. VAT rate from `platform_settings`.
- The quote is stored on the payment (breakdown + period) and approved as quoted (valid 7 days, else re-quote).

## 2. Migrations
`…0025_billing_enum.sql` (enum values must commit before use): `subscription_status` + `restricted`;
`billing_interval` enum (`month`, `year`).

`…0026_billing.sql`:
- **plans**: + `price_yearly`, `features jsonb` (`{"reports_export": true, "loss_prevention": true}`), limits keys
  `max_stores`, `max_registers`, `max_users`; insert **Business** (placeholder prices); `private.plan_feature(org,key)`.
  New `enforce_store_limit` trigger on `stores` (same shape as `enforce_register_limit`, hint `plan_limit_stores`).
- **subscriptions**: + `billing_interval`, `grace_ends_at`, `restricted_at`, `admin_restricted` (+ reason),
  `pending_plan_id` / `pending_interval` (downgrade at period end), `comp_until`, `discount_bp` / `discount_until`.
  Direct super-admin INSERT/UPDATE policies dropped: every write goes through RPCs (audited).
- **platform_settings** (one row, seeded in the migration): `payment_instructions jsonb` (InstaPay handle, wallet
  number, bank details, free text ar/en), `vat_rate_bp`, `grace_days` (7), `cancel_after_days` (60), seller block
  for invoices (name, address, tax id). Authenticated read (instructions only via RPC), super-admin write via RPC.
- **billing_payments** (`org_id`, tenant table): plan, interval, `kind` (new/renewal/upgrade), quote jsonb, subtotal,
  vat, total, `provider` (manual/mock/paymob), `method` (instapay/wallet/bank), `reference` + generated
  `reference_norm` (upper, no spaces/dashes), `receipt_path`, `receipt_sha256`, `status`
  (awaiting_receipt/pending/approved/rejected/canceled/refunded), reject reason, `client_uuid` unique, decided
  by/at, provider ref. Partial uniques: one open payment per org; `(method, reference_norm)` and `receipt_sha256`
  across all non-rejected payments of **all** orgs (a receipt can't be reused by another shop). SELECT for the org's
  owners + super admin; no insert/update policy.
- **billing_invoices** (tenant table, immutable: `prevent_update`/`prevent_delete`): `number` `INV-{year}-{seq:6}`
  from `invoice_counters(year)` locked per year, `payment_id` unique, frozen snapshot (seller, buyer, plan, period,
  lines, VAT), totals, issued_at.
- **private.billing_events** (provider, event_id unique) for idempotent webhooks; **private.billing_notices**
  (org, kind, period_key unique) so each email goes once.
- `private.email_outbox.kind` extended with the billing kinds (to the org's active owners with an email login).
- Storage bucket `billing-receipts` (private, 5 MB, webp/jpeg/png/pdf), path `{org_id}/{payment_id}/{uuid}.ext`:
  owners upload to their org's open payment; super admins read.
- **`private.is_super_admin()` now also requires `auth.jwt()->>'aal' = 'aal2'`**, so every super-admin read and
  write is refused without MFA. `supabase/config.toml`: TOTP `enroll_enabled`/`verify_enabled = true`.

**Effective status** `private.subscription_state(org, now)` → `{status, period_end, grace_ends_at, restrict_at,
plan, interval, features, limits}`:
comp active → active; trialing before `trial_ends_at`; active before `current_period_end`; then **past_due** until
`+ grace_days`; then **restricted**; `admin_restricted` → restricted at once; restricted for `cancel_after_days` →
**canceled** (data kept, same blocks as restricted). Every check uses this, never the stored column alone.

**RPCs** (security definer, `{ok, reason}` / hints mapped to `billing.errors.*`):
- Owner: `billing_overview(org)`, `quote_plan_change(org, plan, interval)`, `start_payment(org, plan, interval,
  client_uuid)` (owner only, returns quote + payment id + provider), `submit_payment_receipt(payment, method,
  reference, path, sha256)` (duplicate reference / receipt → `duplicate_reference` / `duplicate_receipt`),
  `cancel_payment`, `schedule_downgrade(org, plan, interval)` (refused `downgrade_over_limits` with the usage that
  doesn't fit), `cancel_scheduled_change`, `my_invoice(id)`.
- Internal `private.approve_payment(payment, actor, via)`: locks the payment (`not_pending` on a second approval),
  checks amount = quote, activates / renews / upgrades (period maths above), clears restriction, issues the invoice,
  queues `payment_approved`. Used by the admin RPC and by provider webhooks.
- Super admin (aal2, every call writes `audit_log` `platform.*` with org, actor, before/after): `admin_approve_payment`,
  `admin_reject_payment(reason required)`, `admin_refund_payment`, `admin_extend_trial(days)`,
  `admin_set_comp(until)`, `admin_set_discount(bp, until)`, `admin_restrict(reason)` / `admin_restore`,
  `admin_save_plan`, `admin_save_platform_settings`, `admin_overview` (MRR = Σ monthly-equivalent price after
  discount of paying active orgs, counts by status, trials ending in 7 days, pending queue), `admin_orgs(search,
  status, page)`, `admin_org_detail(org)` (read-only: subscription, payments, invoices, usage, stores, staff/register
  counts, last sale time).
- Service role: `billing_provider_event(provider, event_id, payment_id, type, amount)` (idempotent; amount
  mismatch refused and audited), `billing_tick(now)` (persist status changes, apply due downgrades — re-checking
  limits, else keep the plan and notify — and queue notices).
- **Server-side blocks while restricted/canceled**: `add_staff`, `create_invitation`, pairing codes, new registers,
  reactivations (hint `subscription_restricted`). `complete_order`, `complete_return`, `open_shift`,
  `close_shift`, cash movements keep working and flag `billing_restricted` when the till time is past
  `restrict_at` (Rule 15: never drop a sale). Gated flags: `report_*` export path and `loss_prevention_*` check
  `private.plan_feature`.
- **`pos_sync_pull` v4** (wrapping v3 like 0021): adds `billing: {status, restrict_at, grace_ends_at, server_now}`.

## 3. Payment provider abstraction (`src/features/billing/providers/`)
```ts
interface PaymentProvider {
  id: "manual" | "mock";                       // "paymob" later, nothing else changes
  createCharge(i: { paymentId; orgId; total; currency: "EGP"; description }): Promise<ChargeResult>;
  verifyWebhook(req: Request): Promise<ProviderEvent | null>; // null = not genuine
  refund(i: { paymentId; providerRef; amount }): Promise<RefundResult>;
}
```
- `manual`: `createCharge` → `{ kind: "instructions", instructions }` from `platform_settings`; no webhooks
  (`verifyWebhook` → null); `refund` → `{ kind: "manual" }` (the admin sends the money back, the RPC records it).
- `mock`: `createCharge` → `{ kind: "pending", providerRef }`; `simulate(paymentId, "paid" | "failed")` builds a
  webhook body signed HMAC-SHA256 with `BILLING_MOCK_SECRET`; `verifyWebhook` checks the signature (timing-safe) and
  timestamp (5 min); `refund` simulated. Registered only when `BILLING_MOCK_ENABLED=1` and not production.
- `getProvider(id)` registry; `src/app/api/billing/webhook/[provider]/route.ts` → verify → service-role
  `billing_provider_event` → 200 / 401 / 409.

## 4. Owner screens (`src/features/billing/`, route `/billing`, owners only)
- Current plan, interval, status badge, renewal date, usage vs limits, scheduled change, open payment status.
- Plan picker (monthly/yearly), live quote (upgrade difference, credit, VAT), downgrade with the over-limit message.
- Pay: instructions → upload receipt (resized like product images; PDF kept) to `billing-receipts` with the user's
  session, then a Server Action downloads it back with the same session and **computes the SHA-256 on the server**
  before `submit_payment_receipt` (the browser's hash is never trusted).
- History (payments, reject reasons) and invoices → `/billing/invoices/[id]` A4 print view (`@page`, like reports).
- **Banners** in the app shell: trial ending (≤ 3 days), past_due ("N days to pay"), restricted. Restricted or
  canceled: owners are sent to `/billing` from every back-office page; managers see "subscription paused, ask the
  owner". Data is never deleted.

## 5. Till (offline)
- Dexie `config.billing` (+ the last `server_now` seen, so a clock set backwards can't extend grace).
- Sell screen: warning bar from 3 days before `restrict_at` with the date; after it, the cart in progress (started
  before) can still be paid, then new sales show a full "subscription paused — the owner must pay; returns and
  closing the drawer still work" message. Offline tills use the cached schedule, so they honour grace; payment
  lifts the block at the next pull.
- Files: `offline/db.ts` (new version), `offline/pull.ts`, `till-context.ts`, `sell-app.tsx` gate,
  `src/lib/billing.ts` (`tillBillingState(cached, deviceNow)`).

## 6. Super admin panel (`src/app/(admin)/admin/…`, own layout, no shop sidebar)
- `requireSuperAdmin()` in `src/lib/auth.ts`: platform admin **and** `getAuthenticatorAssuranceLevel()` = aal2,
  else `/admin/mfa` (enroll TOTP with QR if no factor, else challenge + verify). The DB check is the real gate.
- Pages: `/admin` (MRR, by status, trials ending soon, pending count), `/admin/payments` (queue: receipt via signed
  URL, reference, amount vs quote, duplicate warnings, approve / reject with reason), `/admin/orgs` (+ filters),
  `/admin/orgs/[id]` (read-only view + extend trial, comp, discount, restrict/restore), `/admin/plans` (prices,
  limits, flags, active), `/admin/settings` (payment instructions, VAT rate, seller info, grace days).

## 7. Emails (`src/features/billing/emails.ts`, ar + en, like `features/staff/emails.ts`)
`trial_ending` (3 days before), `payment_received` (to owners; super admins get a "new pending payment" note),
`payment_approved` (invoice link), `payment_rejected` (reason), `renewal_due` (7 days before period end),
`grace_ending` (2 days before restriction), `restricted`. Queued in `private.email_outbox`, deduped by
`billing_notices`, sent right after the action and by the cron route (`claim_pending_emails` / `mark_email_sent`).

## 8. Tests
- **pgTAP `19_billing.test.sql`** (+ `tenant_tables()` gets `billing_payments`, `billing_invoices`;
  `tests.login_as(uuid, aal default 'aal2')`):
  - forged: owner can't insert/update payments, invoices, subscriptions or approve their own payment; manager and
    cashier can't see payments; other org can't read the receipt object.
  - duplicates: same reference (any spacing/case) or same receipt hash → refused, also across orgs; double approval →
    `not_pending`; concurrent approvals → one invoice (`supabase/scripts/concurrency-approve-payment.sh`).
  - webhook: replayed event id → no-op; amount mismatch → refused + audited.
  - lifecycle with pinned `now`: trial end → past_due → restricted at +7 d → canceled; comp, extend trial, admin
    restrict/restore; restricted blocks `add_staff`/invites/pairing but `complete_order` succeeds and is flagged.
  - proration vectors (shared), VAT, discount; invoice numbers sequential per year.
  - downgrade over limits refused with the usage; downgrade applied at period end; re-check at application.
  - **super admin with aal1**: reads 0 rows of other orgs, every `admin_*` RPC → 42501.
  - plan limits: `max_stores` trigger; feature flags gate export / loss-prevention RPCs.
- **Vitest `tests/unit/billing.test.ts`**: proration/VAT vectors, `tillBillingState` (grace, restricted, clock set
  back), mock provider signature (valid, tampered, expired), manual provider.
- **Playwright**:
  - `billing.spec.ts`: owner picks Pro, sees instructions, uploads a receipt; super admin (TOTP enrolled in the test
    with a secret read from the enroll screen) approves → invoice print view numbered; reject flow with reason;
    duplicate reference message; downgrade over limits message; admin without MFA → `/admin/mfa`.
  - `billing-till.spec.ts`: org past_due → till pulls → offline, `page.clock` inside grace sells; past `restrict_at`
    blocks new sales with the message (return still works); back online, sale accepted and flagged.
  - `billing-mock.spec.ts`: full renewal cycle with the mock provider: trial → charge → signed `paid` webhook →
    active + invoice → time shifted near period end → cron → `renewal_due` in Mailpit → `failed` webhook → still due
    → past grace → restricted email → `paid` → active again, period extended.

## 9. Verification / merge gate
`pnpm typecheck && pnpm lint && pnpm test && pnpm db:reset && pnpm test:db && pnpm db:types`; browser run-through
(owner billing, admin panel with MFA, till banner); independent review (security reviewer on RPCs/RLS/webhook);
then the full gate: no servers on 3000/3100, `pnpm build`, `pnpm db:reset`, full `pnpm test:e2e`. Launch checklist
gains `CRON_SECRET`, Supabase MFA (TOTP) enabled, `BILLING_MOCK_ENABLED` unset in production.

## Order of work
1. Branch, migrations 0025/0026, pgTAP, `db:types`. 2. `src/lib/billing.ts` + unit tests. 3. Providers + webhook +
cron routes. 4. Owner `/billing` + banners + emails. 5. Super admin panel + MFA. 6. Till integration. 7. e2e,
docs (`docs/phase7-plan.md`, CLAUDE.md), review, merge gate, merge to `main`, push.
