Status: **Approved and implemented (2026-11-01).** Deviations from this plan:
- Names and phones of PIN-only staff live in `profiles` (no `display_name`/`phone` on `org_members`); owners lost direct UPDATE/DELETE on members.
- `change_pin_on_till` checks the current PIN on the server instead of a signed proof; it also brings back members whose keys were revoked (reactivated, role changed).
- After the independent code and security reviews: keys from a PIN someone else set are provisional (never sign), enrollment refused while `must_change`, devices bound to their own register, re-pairing turns the old device off, accepting an invitation needs an email-link session and sets the password, `/pair` prechecks the code before making an account, paired tills have no sign-out, managers only see actions for cashiers wholly in their branches, `/auth/confirm` takes only `type=email` (or a PKCE code), `Referrer-Policy: no-referrer` on token URLs.
- Test fixtures put both test orgs on Pro; `15_staff` switches org B to Starter for the limits.

# Staff management, register pairing & invitations

## Context
Members can only be added by SQL today (`org_members` has no insert policy, "until the invite flow"). Shops need to
add cashiers who have no email, put a new till into service without anyone typing an owner's password on it, invite
managers/owners by email, manage staff over time (role, branches, PIN, deactivate), hand the business to a new
owner, and stay inside their plan (`plans.limits` exists but is never enforced). Everything stays local-first on the
till and authorized in the database.

Branch `phase-5b-staff` from up-to-date `main`; this plan is copied to `docs/staff-plan.md`.
New dependency: `qrcode` (QR for pairing). New env: `SUPABASE_SERVICE_ROLE_KEY` (server only).

Decisions (2026-11-01, with the owner):
- **Service role, narrowly.** `src/lib/supabase/admin.ts` (`import "server-only"`) only creates *inert* auth accounts
  (synthetic `@staff.invalid` / `@device.invalid` email, random password never stored, `app_metadata.kind` +
  `created_by`) and sends invite mail. Every rule is checked by an RPC; the account is deleted if the RPC refuses.
- **Invitations** go through Supabase Auth's mailer (sign-in link → `/invite/<token>`), plus "copy link".
- **First PIN change needs a connection**; until then that cashier can't sell (others can).
- **Ownership transfer**: target manager becomes owner, the old owner becomes a manager of every branch.

---

## 1. Database — migration `…0021_staff.sql`

**Columns**
- `org_members`: `kind` (`person` | `device`, immutable, device ⇒ role `cashier`), `login` (`email` | `pin`),
  `display_name`, `phone` (normalized with the `src/lib/phone.ts` rules), `deactivated_at`, `deactivated_by`.
- `member_pins.must_change boolean default false`.
- `registers.paired_member_id` → `(id, org_id)` of a device member.

**New tables** (RLS on + forced, SELECT only for owners/managers of the store/org, writes only via RPCs, added to
`tests.tenant_tables()`, composite FKs):
- `pairing_codes` (org_id, store_id, register_id null = new register, register_name/code, `code_hash` unique,
  `expires_at` = now()+15 min, created_by, used_at, used_member_id, revoked_at).
- `invitations` (org_id, email citext-style lower, role `manager`/`owner`, `token_hash`, expires_at = +7 days,
  status `pending`/`accepted`/`revoked`, invited_by, accepted_by, sent_count, last_sent_at) + `invitation_stores`.
- `private.pairing_failures` (timestamps; global throttle on wrong codes).

**Plan limits** — `private.plan_limit(org, key)` reads the org's subscription plan (default plan if none).
Triggers with a per-org advisory lock, so every path (RPC, direct insert, reactivation) is covered:
- `org_members` before insert / update of `status`: active `person` members ≤ `max_users` → hint `plan_limit_staff`.
- `registers` before insert / update of `is_active`: active registers ≤ `max_registers` → hint `plan_limit_registers`.
- `create_invitation` / `create_pairing_code` (new register) also count pending invites / unused codes, so a seat
  isn't promised twice.

**Role rules** (one helper, `private.can_manage_member(actor, target_role, store_ids)`):
owner → may manage managers and cashiers anywhere; manager → only cashiers, only in branches they hold, only giving
branches they hold; nobody sets `owner` except `accept_invitation` (owner invite) and `transfer_ownership`; nobody
deactivates or demotes themselves; the last-owner trigger stays.

**RPCs** (security definer, `search_path=''`, audit row each: `member.add`, `member.update`, `member.deactivate`,
`member.reactivate`, `member.pin_reset`, `member.pin_change`, `register.pair_code`, `register.pair`,
`register.unpair`, `invitation.create/resend/revoke/accept`, `org.ownership_transfer`):
- `add_staff(org, user_id, name, phone, role, store_ids, pin, secret, wrapped)` — user_id must be an inert `staff`
  account created by this caller and a member nowhere. Saves the bcrypt PIN (6 digits, `must_change`) and, for
  cashiers, the browser-wrapped key (same checks as `set_my_pin`).
- `update_staff(member, name, phone, role, store_ids)`, `set_staff_status(member, active)`,
  `reset_staff_pin(member, pin, secret, wrapped)` (new key, `must_change`, old keys revoked).
- `change_pin_on_till(register, device, member, key_id, proof, new_pin, secret, wrapped)` — signed with the current
  key (`pin_change|member|register|new_key_digest`), clears `must_change`. `set_my_pin` clears it too.
- `create_pairing_code(store, register_id | name+code)` → returns the 8-char code (Crockford base32, shown
  `XXXX-XXXX`) once; `revoke_pairing_code`; `unpair_register(register)` (deactivates its device member).
- `redeem_pairing_code(code, device_user_id, device_id)` — **granted to `service_role` only**: locks the code, refuses
  used / revoked / expired (`pairing_code_used`, `…_expired`, `…_invalid`), throttles wrong guesses globally, creates
  the register if new (limit trigger), makes a `device` member of that one store, links it, replaces any previous
  device of that register, calls the `claim_register` logic for the device id.
- `create_invitation`, `resend_invitation` (new token, new expiry, old link dead), `revoke_invitation`,
  `get_invitation(token)` (org name, role, whether the signed-in email matches), `accept_invitation(token)` (email
  must match the signed-in user; a disabled member of that org is reactivated with the invited role/stores).
- `transfer_ownership(org, member, confirm_name, pin)` — owner only; target is an active `person` manager with an
  email login; org name typed + owner's PIN checked with the existing throttled `private.check_approver_pin`.

**Device members can never act on their own:** `private.resolve_actor` refuses a `device` member (unsigned sales,
events, shifts all go through it); the 5 remaining `m.user_id = auth.uid()` lookups in 0015/0018/0020, `set_my_pin`,
`enroll_till_key` (as caller), `create_organization` and `request_approval` exclude `kind = 'device'`. A device
session can read its branch like a cashier and run till sync; every money action still needs a member's signature.

**Deactivation reaches tills:** the existing `revoke_member_keys` trigger revokes keys on status change;
`pos_sync_pull` v3 lists only active `person` members (name = `display_name` or profile), adds `must_change`, and the
till already replaces `members` and drops unknown `till_keys` on each pull. Offline sales signed *after* the
revocation fail `verify_proof` at sync → refused, kept in `sync_failures` (rule 15), shown on `/sync`.

## 2. App

- `src/lib/supabase/admin.ts` (service role, server only) + `.env.example`.
- `src/features/staff/` — `actions.ts` (re-check session, `requireEditor`, create inert account → RPC → delete on
  failure), `schemas.ts` (zod: name, phone, role, stores, 6-digit PIN with the `set_my_pin` strength rules),
  components: staff table, add/edit form, reset-PIN dialog, deactivate confirm, invitations panel (send, resend,
  copy link, revoke), transfer-ownership dialog (type org name + PIN).
  The initial PIN wraps a fresh key in the manager's browser with `createMemberKey` (`src/features/pos/offline/keys.ts`).
- Routes: `(app)/staff`, `(app)/staff/[id]`, `(app)/settings/registers` (pairing code + QR, active codes, paired
  devices, unpair), `/pair` (public: enter or scan code → `pairDevice` action creates the device account, redeems,
  signs the browser in, sets `pos_register` → `/sell`), `/invite/[token]` (sign in / sign up with `next`, then accept),
  `/auth/confirm` (`verifyOtp` token-hash route for the invite mail; template in `supabase/templates/`).
- `src/proxy.ts`/DAL: `/pair` and `/invite/*` reachable signed out; a device session is sent to `/sell` from `(app)`;
  a user whose memberships are all disabled sees "access removed" (not onboarding). Sidebar entries (owner/manager).
- `createRegister` maps `plan_limit_registers`; all plan errors show "your plan allows N … — upgrade to Pro".
- Till: `lock-screen.tsx` — after unlocking with a `must_change` PIN, a new-PIN step (online → `change_pin_on_till`,
  re-wrap locally; offline → "connect to set your PIN", no selling). Sign-out on a paired till warns it unpairs.
- Messages in `ar.json` + `en.json`; CLAUDE.md (rules 11, roles table, schema table, roadmap) updated.

## 3. Tests
- pgTAP `15_staff.test.sql` (+ fixtures, `07_tampering` for new tables): manager can't create/promote/edit an owner or
  manager, can't grant branches they don't hold; self-deactivate refused; plan limits for staff (add, accept,
  reactivate, direct insert) and registers (insert, reactivate, pairing new register); pairing code reuse, expiry,
  revoke, wrong guesses throttled, non-service-role can't redeem; device member can't act unsigned, isn't pulled, can't
  `set_my_pin`/create an org; deactivated member's keys revoked and gone from the pull; invitation expiry, revoke,
  resend kills old token, email mismatch; transfer needs owner + name + PIN; audit rows written.
- Vitest: schemas, pairing-code format/normalize, must-change lock flow.
- Playwright `staff.spec.ts`: manager adds cashier → fresh browser pairs with code → cashier unlocks PIN-only and must
  change PIN; **deactivated user on an offline till**: till offline, owner deactivates cashier, cashier sells offline,
  back online → sale refused & listed on `/sync`, cashier gone from the lock screen.

## 4. Verification
`pnpm db:reset && pnpm test:db && pnpm db:types`, `pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm test:e2e`,
browser run-through (add staff, pair, invite via Mailpit, transfer), independent code + security review (subagents),
fixes, then merge into `main` and push.
