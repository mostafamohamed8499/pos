-- Phase 7 billing: shared math, lifecycle, payments (forged / duplicate / double approvals), provider
-- webhooks, downgrades over limits, restriction, feature flags, and super admins without MFA.
begin;
\ir fixtures/tenants.psql
select no_plan();

\set org_a '''aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'''
\set org_b '''bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'''
\set owner_a '''11111111-1111-1111-1111-111111111111'''
\set owner_b '''22222222-2222-2222-2222-222222222222'''
\set cashier_a '''33333333-3333-3333-3333-333333333333'''
\set manager_a '''44444444-4444-4444-4444-444444444444'''
\set admin '''55555555-5555-5555-5555-555555555555'''

-- ---------------------------------------------------------------------------
-- Shared vectors (= tests/unit/billing.test.ts)
-- ---------------------------------------------------------------------------
select is(private.prorate_upgrade(o, n, l, t), want, format('prorate_upgrade(%s, %s, %s, %s)', o, n, l, t))
from (values (30000::bigint, 60000::bigint, 15, 30, 15000::bigint), (30000, 60000, 17, 31, 16452),
             (30000, 60000, 0, 30, 0), (60000, 30000, 10, 30, 0), (30000, 60001, 1, 30, 1000), (1, 2, 1, 2, 1),
             (30000, 60000, 45, 30, 30000)) v(o, n, l, t, want);

select is(private.prorate_credit(o, l, t), want, format('prorate_credit(%s, %s, %s)', o, l, t))
from (values (30000::bigint, 10, 30, 10000::bigint), (30000, 31, 30, 30000), (29999, 15, 30, 15000),
             (300000, 200, 365, 164384)) v(o, l, t, want);

select is(private.billing_amounts(c, d, vat), want, format('billing_amounts(%s, %s, %s)', c, d, vat))
from (values
  (60000::bigint, 0, 1400, '{"charge": 60000, "discount": 0, "subtotal": 60000, "vat": 8400, "total": 68400}'::jsonb),
  (60000, 2500, 1400, '{"charge": 60000, "discount": 15000, "subtotal": 45000, "vat": 6300, "total": 51300}'),
  (16452, 0, 1400, '{"charge": 16452, "discount": 0, "subtotal": 16452, "vat": 2303, "total": 18755}'),
  (5, 1000, 1400, '{"charge": 5, "discount": 1, "subtotal": 4, "vat": 1, "total": 5}'),
  (-100, 0, 1400, '{"charge": 0, "discount": 0, "subtotal": 0, "vat": 0, "total": 0}'),
  (60000, 10000, 1400, '{"charge": 60000, "discount": 60000, "subtotal": 0, "vat": 0, "total": 0}')) v(c, d, vat, want);

-- ---------------------------------------------------------------------------
-- Lifecycle with a pinned clock: trialing → past_due → restricted (+7 d) → canceled (+60 d)
-- ---------------------------------------------------------------------------
update public.subscriptions set trial_ends_at = '2026-03-01 00:00+00' where org_id = :org_a;
select is(private.subscription_state(:org_a, '2026-02-20') ->> 'status', 'trialing', 'trial before its end');
select is(private.subscription_state(:org_a, '2026-03-02') ->> 'status', 'past_due', 'trial ended: past_due (grace)');
select is(private.subscription_state(:org_a, '2026-03-07 23:59+00') ->> 'status', 'past_due', 'grace lasts 7 days');
select is(private.subscription_state(:org_a, '2026-03-08 00:00+00') ->> 'status', 'restricted', 'restricted after grace');
select is((private.subscription_state(:org_a, '2026-03-02') ->> 'restrict_at')::timestamptz, '2026-03-08 00:00+00'::timestamptz,
  'restrict_at = end + grace days');
select is(private.subscription_state(:org_a, '2026-05-07 00:00+00') ->> 'status', 'canceled', 'canceled 60 days later');

update public.subscriptions set status = 'active', current_period_start = '2026-01-01 00:00+00',
  current_period_end = '2026-01-31 00:00+00' where org_id = :org_a;
select is(private.subscription_state(:org_a, '2026-01-15') ->> 'status', 'active', 'paid period: active');
select is(private.subscription_state(:org_a, '2026-02-02') ->> 'status', 'past_due', 'period ended: past_due');

-- ---------------------------------------------------------------------------
-- Quotes (pinned clock): org A on Pro monthly, 15 of 30 days left
-- ---------------------------------------------------------------------------
select private.billing_quote(:org_a, (select id from public.plans where code = 'business'), 'month',
                             '2026-01-16 00:00+00') as q1 \gset
select is((:'q1'::jsonb) ->> 'kind', 'upgrade', 'Pro → Business mid-period is an upgrade');
select is(((:'q1'::jsonb) ->> 'charge')::bigint, 30000::bigint, 'charge = (120000 − 60000) × 15 / 30');
select is(((:'q1'::jsonb) ->> 'vat')::bigint, 4200::bigint, 'VAT 14% of the charge');
select is(((:'q1'::jsonb) ->> 'total')::bigint, 34200::bigint, 'total in piasters');
select is(((:'q1'::jsonb) ->> 'period_end')::timestamptz, '2026-01-31 00:00+00'::timestamptz, 'period end unchanged');

select private.billing_quote(:org_a, (select id from public.plans where code = 'pro'), 'year',
                             '2026-01-16 00:00+00') as q2 \gset
select is(((:'q2'::jsonb) ->> 'credit')::bigint, 30000::bigint, 'month → year: credit for the unused half');
select is(((:'q2'::jsonb) ->> 'charge')::bigint, 570000::bigint, 'month → year: yearly price minus the credit');
select is((:'q2'::jsonb) ->> 'start_mode', 'now', 'month → year: the new period starts at approval');

select throws_ok($$ select private.billing_quote('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    (select id from public.plans where code = 'starter'), 'month', '2026-01-16 00:00+00') $$,
  'P0001', 'Use a scheduled change', 'a cheaper plan mid-period must be scheduled');

select private.billing_quote(:org_a, (select id from public.plans where code = 'pro'), 'month',
                             '2026-02-03 00:00+00') as q3 \gset
select is((:'q3'::jsonb) ->> 'kind', 'renewal', 'past_due: a renewal');
select is(((:'q3'::jsonb) ->> 'period_start')::timestamptz, '2026-01-31 00:00+00'::timestamptz,
  'a late payer continues from the old period end (no free days)');

-- ---------------------------------------------------------------------------
-- Payments: owner flow, forged writes, double approval
-- ---------------------------------------------------------------------------
update public.subscriptions set current_period_start = now() - interval '15 days',
  current_period_end = now() + interval '15 days' where org_id = :org_a;

select tests.login_as(:owner_a);
select lives_ok($$ select public.start_payment('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'business', 'month',
  'c0000000-0000-4000-8000-00000000a001') $$, 'owner starts an upgrade payment');
select is((public.start_payment('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'business', 'month',
  'c0000000-0000-4000-8000-00000000a001') ->> 'replayed')::boolean, true, 'start_payment is idempotent');
select throws_ok($$ select public.start_payment('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'business', 'month',
  gen_random_uuid()) $$, 'P0001', 'A payment is open', 'one open payment per org');
select tests.logout();

select id as pay_a from public.billing_payments where client_uuid = 'c0000000-0000-4000-8000-00000000a001' \gset
-- submit_payment_receipt is the server's (service role): it trusts the hash the server computed.
select tests.login_as(:owner_a);
select throws_ok(format($$ select public.submit_payment_receipt('11111111-1111-1111-1111-111111111111', %L,
    'instapay', 'TX-777-001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('f', 64)) $$, :'pay_a', :'pay_a'),
  '42501', null, 'an owner cannot call submit_payment_receipt with a made-up hash');
select tests.logout();
select throws_ok(format($$ select public.submit_payment_receipt('11111111-1111-1111-1111-111111111111', %L,
    'instapay', 'TX-777-001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('a', 64)) $$, :'pay_a', :'pay_a'),
  'P0001', 'Receipt missing', 'a receipt must be uploaded first');
select throws_ok(format($$ select public.submit_payment_receipt('44444444-4444-4444-4444-444444444444', %L,
    'instapay', 'TX-777-001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('a', 64)) $$, :'pay_a', :'pay_a'),
  '42501', null, 'only an owner of the org may submit the receipt');

insert into storage.objects (bucket_id, name) values
  ('billing-receipts', format('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', :'pay_a'));

select throws_ok(format($$ select public.submit_payment_receipt('11111111-1111-1111-1111-111111111111', %L, 'instapay', 'fixture a 0001',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('a', 64)) $$, :'pay_a', :'pay_a'),
  'P0001', 'Reference used', 'a reference already approved (other spacing / case) is refused');
select lives_ok(format($$ select public.submit_payment_receipt('11111111-1111-1111-1111-111111111111', %L, 'instapay', 'TX-777-001',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('a', 64)) $$, :'pay_a', :'pay_a'),
  'owner submits the receipt');
select is((select status from public.billing_payments where id = :'pay_a'), 'pending', 'payment pending approval');
select tests.login_as(:owner_a);

-- Forged writes: no policy lets an owner change a payment, invoice or subscription.
select is(tests.update_count('billing_payments', :org_a), 0::bigint, 'owner cannot update payments');
select is((select count(*) from (select 1 from public.billing_payments where id = :'pay_a') x), 1::bigint,
  'owner reads own payment');
select results_eq(format($$ with u as (update public.billing_payments set status = 'approved' where id = %L
  returning 1) select count(*) from u $$, :'pay_a'), $$ values (0::bigint) $$, 'owner cannot approve by direct update');
select throws_ok($$ insert into public.billing_invoices (org_id, payment_id, number, snapshot, subtotal, vat_amount, total)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', gen_random_uuid(), 'INV-2026-999999', '{}', 0, 0, 0) $$,
  '42501', null, 'owner cannot forge an invoice');
select results_eq($$ with u as (update public.subscriptions set current_period_end = now() + interval '10 years'
  returning 1) select count(*) from u $$, $$ values (0::bigint) $$, 'owner cannot extend their own subscription');
select throws_ok(format($$ select public.admin_approve_payment(%L) $$, :'pay_a'), '42501', null,
  'owner cannot approve their own payment');
select throws_ok($$ select public.billing_provider_event('manual', 'x', gen_random_uuid(), 'paid', 1) $$,
  '42501', null, 'users cannot post provider events');
select tests.logout();

select tests.login_as(:manager_a);
select is((select count(*) from public.billing_payments), 0::bigint, 'managers see no payments');
select is((select count(*) from public.billing_invoices), 0::bigint, 'managers see no invoices');
select tests.logout();
select tests.login_as(:cashier_a);
select is((select count(*) from public.billing_payments), 0::bigint, 'cashiers see no payments');
select tests.logout();
select tests.login_as(:owner_b);
select is((select count(*) from storage.objects where bucket_id = 'billing-receipts'), 0::bigint,
  'another org cannot read the receipt file');
select tests.logout();

-- Super admin without MFA: refused everywhere.
select tests.login_as(:admin, 'aal1');
select is((select count(*) from public.billing_payments), 0::bigint, 'super admin without MFA reads no payments');
select is(tests.visible_count('orders', :org_a), 0::bigint, 'super admin without MFA reads no orders');
select throws_ok(format($$ select public.admin_approve_payment(%L) $$, :'pay_a'), '42501', null,
  'super admin without MFA cannot approve');
select throws_ok($$ select public.admin_overview() $$, '42501', null, 'super admin without MFA: no overview');
select throws_ok($$ select public.admin_restrict('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'abuse') $$, '42501', null,
  'super admin without MFA cannot restrict');
select is(public.is_platform_admin(), true, 'the app still knows it is a platform admin (to ask for MFA)');
select tests.logout();

-- Super admin with MFA approves; a second approval is refused.
select tests.login_as(:admin, 'aal2');
select is((select count(*) from public.billing_payments where status = 'pending'), 1::bigint, 'admin sees the queue');
select is((select count(*) from storage.objects where bucket_id = 'billing-receipts'), 1::bigint,
  'admin reads the receipt file');
select lives_ok(format($$ select public.admin_approve_payment(%L) $$, :'pay_a'), 'admin approves');
select throws_ok(format($$ select public.admin_approve_payment(%L) $$, :'pay_a'), 'P0001', 'Not pending',
  'a second approval is refused');
select tests.logout();

select is((select count(*) from public.billing_invoices where payment_id = :'pay_a'), 1::bigint, 'one invoice');
select matches((select number from public.billing_invoices where payment_id = :'pay_a'), '^INV-[0-9]{4}-000001$',
  'invoices are numbered per year');
select is((select p.code from public.subscriptions s join public.plans p on p.id = s.plan_id where s.org_id = :org_a),
  'business', 'approval upgraded the plan');
select is((select status::text from public.subscriptions where org_id = :org_a), 'active', 'subscription active');
select ok(exists (select 1 from public.audit_log where action = 'platform.payment_approve' and entity_id = :'pay_a'
                  and actor_id = :admin), 'the approval is audited with the admin');
select ok(exists (select 1 from private.email_outbox where kind = 'payment_approved' and org_id = :org_a),
  'payment_approved email queued');
select ok(exists (select 1 from private.email_outbox where kind = 'payment_pending_admin' and to_user_id = :admin),
  'admins are told about a pending payment');
select throws_ok(format($$ update public.billing_invoices set total = 0 where payment_id = %L $$, :'pay_a'),
  'P0001', null, 'invoices are immutable');

-- ---------------------------------------------------------------------------
-- Duplicates across orgs (reference and file)
-- ---------------------------------------------------------------------------
select tests.login_as(:owner_b);
select lives_ok($$ select public.start_payment('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'pro', 'month',
  'c0000000-0000-4000-8000-00000000b001') $$, 'org B starts a payment');
select tests.logout();
select id as pay_b from public.billing_payments where client_uuid = 'c0000000-0000-4000-8000-00000000b001' \gset
insert into storage.objects (bucket_id, name) values
  ('billing-receipts', format('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/%s/r.webp', :'pay_b'));
select throws_ok(format($$ select public.submit_payment_receipt('22222222-2222-2222-2222-222222222222', %L, 'instapay', 'tx 777 001',
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/%s/r.webp', repeat('b', 64)) $$, :'pay_b', :'pay_b'),
  'P0001', 'Reference used', 'another org cannot reuse a reference');
select throws_ok(format($$ select public.submit_payment_receipt('22222222-2222-2222-2222-222222222222', %L, 'instapay', 'TX-888-002',
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/%s/r.webp', repeat('a', 64)) $$, :'pay_b', :'pay_b'),
  'P0001', 'Receipt used', 'another org cannot reuse the same receipt file');
select throws_ok(format($$ select public.submit_payment_receipt('22222222-2222-2222-2222-222222222222', %L, 'instapay', 'TX-888-002',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/%s/r.webp', repeat('b', 64)) $$, :'pay_b', :'pay_a'),
  'P0001', 'Receipt missing', 'a receipt path outside the payment''s folder is refused');
select tests.login_as(:owner_b);
select lives_ok(format($$ select public.cancel_payment(%L) $$, :'pay_b'), 'owner cancels the open payment');
select tests.logout();

-- ---------------------------------------------------------------------------
-- Provider webhooks (mock provider, as the server would call them)
-- ---------------------------------------------------------------------------
update public.platform_settings set providers = '{manual,mock}';
select tests.login_as(:owner_b);
select lives_ok($$ select public.start_payment('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'pro', 'month',
  'c0000000-0000-4000-8000-00000000b002', 'mock') $$, 'org B starts a mock payment');
select tests.logout();
select id as pay_m, total as pay_m_total from public.billing_payments
where client_uuid = 'c0000000-0000-4000-8000-00000000b002' \gset
select tests.login_as(:owner_b);
select throws_ok(format($$ select public.cancel_payment(%L) $$, :'pay_m'), 'P0001', 'Gateway payment in progress',
  'a gateway payment can''t be canceled while the charge may still go through');
select tests.logout();

select is(public.billing_provider_event('mock', 'evt-1', :'pay_m', 'paid', :pay_m_total - 1) ->> 'reason',
  'amount_mismatch', 'a webhook with the wrong amount is refused');
select ok(exists (select 1 from public.audit_log where action = 'platform.payment_amount_mismatch'
                  and entity_id = :'pay_m'), 'the mismatch is audited');
select is(public.billing_provider_event('mock', 'evt-1', :'pay_m', 'paid', :pay_m_total) ->> 'replayed', 'true',
  'a replayed event id is a no-op');
select is(public.billing_provider_event('mock', 'evt-2', :'pay_m', 'paid', :pay_m_total) ->> 'ok', 'true',
  'a genuine paid event approves');
select is(public.billing_provider_event('mock', 'evt-3', :'pay_m', 'paid', :pay_m_total) ->> 'reason', 'not_pending',
  'a second paid event approves nothing');
select is((select count(*) from public.billing_invoices where payment_id = :'pay_m'), 1::bigint,
  'still one invoice');
select is(public.billing_provider_event('manual', 'evt-4', :'pay_m', 'paid', :pay_m_total) ->> 'reason', 'not_found',
  'an event from another provider is ignored');

-- ---------------------------------------------------------------------------
-- Downgrade over limits, applied at period end
-- ---------------------------------------------------------------------------
select tests.login_as(:owner_a);
select throws_like($$ select public.schedule_downgrade('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'starter', 'month') $$,
  'Over the plan limits', 'downgrade refused while 2 branches are open (Starter allows 1)');
select tests.logout();
select is((select private.over_limits(:org_a, (select limits from public.plans where code = 'starter'))),
  '{"max_stores": {"max": 1, "used": 2}}'::jsonb, 'the refusal names what does not fit');
update public.stores set is_active = false where id = 'a2000000-0000-0000-0000-000000000002';
update public.registers set is_active = false where id = 'a2e00000-0000-0000-0000-000000000002';
select tests.login_as(:owner_a);
select lives_ok($$ select public.schedule_downgrade('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'starter', 'month') $$,
  'downgrade scheduled once usage fits');
select tests.logout();
select is((select p.code from public.subscriptions s join public.plans p on p.id = s.plan_id where s.org_id = :org_a),
  'business', 'the plan does not change before the period ends');
select is((public.billing_tick(now() + interval '20 days') ->> 'downgrades')::integer, 1, 'the tick applies it at period end');
select is((select p.code from public.subscriptions s join public.plans p on p.id = s.plan_id where s.org_id = :org_a),
  'starter', 'org A is on Starter');
select throws_ok($$ insert into public.stores (org_id, name, code)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'A3', 'A3') $$, 'P0001', 'Plan limit reached',
  'Starter allows one branch (max_stores)');

-- ---------------------------------------------------------------------------
-- Restriction: no growth, but tills keep syncing (flagged)
-- ---------------------------------------------------------------------------
select tests.login_as(:admin, 'aal2');
select throws_ok($$ select public.admin_restrict('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '') $$, 'P0001',
  'Reason required', 'a restriction needs a reason');
select lives_ok($$ select public.admin_restrict('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Chargeback') $$,
  'admin restricts org A');
select tests.logout();
select is(private.subscription_state(:org_a) ->> 'status', 'restricted', 'org A restricted');
select throws_ok($$ insert into public.invitations (org_id, email, role, token_hash, expires_at, invited_by)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'x@test.local', 'manager', '\x01', now() + interval '1 day',
          '11111111-1111-1111-1111-111111111111') $$,
  'P0001', 'Subscription restricted', 'restricted: no invitations');
select throws_ok($$ update public.registers set is_active = true where id = 'a2e00000-0000-0000-0000-000000000002' $$,
  'P0001', 'Subscription restricted', 'restricted: no registers');
select throws_ok($$ insert into public.pairing_codes (org_id, store_id, register_name, register_code, code_hash,
  expires_at, created_by) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1000000-0000-0000-0000-000000000001',
  'X', 'RX', '\x02', now() + interval '15 minutes', '11111111-1111-1111-1111-111111111111') $$,
  'P0001', 'Subscription restricted', 'restricted: no pairing codes');
select lives_ok($$ insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, status,
    subtotal, total, paid_total, created_by, completed_at, client_created_at)
  values ('a0d00000-0000-0000-0000-0000000000f1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'A1-R1-F1',
    'completed', 100, 100, 100, '33333333-3333-3333-3333-333333333333', now(), now()) $$,
  'a sale rung up while restricted is still stored');
select ok(exists (select 1 from public.sync_flags where order_id = 'a0d00000-0000-0000-0000-0000000000f1'
                  and kind = 'billing_restricted'), 'and flagged billing_restricted');
select lives_ok($$ insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, status,
    subtotal, total, paid_total, created_by, completed_at, client_created_at)
  values ('a0d00000-0000-0000-0000-0000000000f2', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'a1000000-0000-0000-0000-000000000001', 'a1e00000-0000-0000-0000-000000000001', gen_random_uuid(), 'A1-R1-F2',
    'completed', 100, 100, 100, '33333333-3333-3333-3333-333333333333', now(), now() - interval '1 hour') $$,
  'an offline sale from before the restriction syncs');
select ok(not exists (select 1 from public.sync_flags where order_id = 'a0d00000-0000-0000-0000-0000000000f2'),
  'and is not flagged');
select tests.login_as(:owner_a);
select is((public.pos_sync_pull('a1e00000-0000-0000-0000-000000000001', null, null, null) -> 'billing' ->> 'status'),
  'restricted', 'the till pull carries the billing state');
select tests.logout();

select tests.login_as(:admin, 'aal2');
select lives_ok($$ select public.admin_restore('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') $$, 'admin restores org A');
select tests.logout();
select is(private.subscription_state(:org_a) ->> 'status', 'active', 'org A active again');
select ok(exists (select 1 from public.audit_log where action = 'platform.restrict' and org_id = :org_a),
  'restriction audited');

-- ---------------------------------------------------------------------------
-- Trial extension, comp, discount, emails once
-- ---------------------------------------------------------------------------
update public.subscriptions set plan_id = (select id from public.plans where code = 'pro'), status = 'trialing',
  current_period_start = null, current_period_end = null, trial_ends_at = now() + interval '2 days'
where org_id = :org_b;
select is((public.billing_tick() ->> 'emails')::integer > 0, true, 'the tick queues trial_ending');
select is((select count(*) from private.email_outbox where org_id = :org_b and kind = 'trial_ending'), 1::bigint,
  'one trial_ending email');
select public.billing_tick();
select is((select count(*) from private.email_outbox where org_id = :org_b and kind = 'trial_ending'), 1::bigint,
  'each notice goes once');

select tests.login_as(:admin, 'aal2');
select lives_ok($$ select public.admin_extend_trial('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 10) $$, 'trial extended');
select lives_ok($$ select public.admin_set_discount('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 2500, null) $$, 'discount set');
select is((public.admin_overview() ->> 'pending_payments')::integer, 0, 'overview counts pending payments');
select tests.logout();
select cmp_ok((select trial_ends_at from public.subscriptions where org_id = :org_b), '>',
  now() + interval '11 days', 'trial end moved by 10 days');
select is((private.billing_quote(:org_b, (select id from public.plans where code = 'pro'), 'month') ->> 'discount')::bigint,
  15000::bigint, 'the discount applies to the next charge');

update public.subscriptions set trial_ends_at = now() - interval '30 days' where org_id = :org_b;
select is(private.subscription_state(:org_b) ->> 'status', 'restricted', 'org B lapsed');
select tests.login_as(:admin, 'aal2');
select lives_ok($$ select public.admin_set_comp('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', now() + interval '30 days',
  'Launch partner') $$, 'admin comps org B');
select tests.logout();
select is(private.subscription_state(:org_b) ->> 'status', 'active', 'a comp makes it active');
select is(private.org_mrr(:org_b), 0::bigint, 'a comp adds no MRR');

-- ---------------------------------------------------------------------------
-- Feature flags
-- ---------------------------------------------------------------------------
update public.plans set features = '{"reports_export": true, "loss_prevention": false}' where code = 'starter';
select tests.login_as(:owner_a);
select throws_ok($$ select public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day', now()) $$,
  'P0001', 'Not in plan', 'loss prevention is off on this plan');
select is((public.billing_status('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') -> 'features' ->> 'loss_prevention'), 'false',
  'members see the plan''s flags');
select tests.logout();

select tests.login_as(:admin, 'aal2');
select throws_ok($$ select public.admin_save_plan('{"code": "starter", "name_ar": "x", "name_en": "x",
  "price_monthly": 1, "price_yearly": 1, "limits": {"max_cats": 1}}') $$, 'P0001', 'Bad limits', 'unknown limit keys are refused');
select lives_ok($$ select public.admin_save_plan('{"code": "starter", "name_ar": "الأساسية", "name_en": "Starter",
  "price_monthly": 35000, "price_yearly": 350000, "limits": {"max_stores": 1, "max_registers": 2, "max_users": 3},
  "features": {"reports_export": true, "loss_prevention": true}}') $$, 'admin edits a plan');
select tests.logout();
select is((select price_monthly from public.plans where code = 'starter'), 35000::bigint, 'plan saved');
select ok(exists (select 1 from public.audit_log where action = 'platform.plan_save'), 'plan edit audited');

-- ---------------------------------------------------------------------------
-- Review fixes: prepay stacking, "downgrade" to a dearer plan, stale admin approval, 100% discount,
-- loss-prevention authorization before the plan flag
-- ---------------------------------------------------------------------------
update public.subscriptions set plan_id = (select id from public.plans where code = 'pro'), status = 'active',
  billing_interval = 'month', current_period_start = now() + interval '5 days',
  current_period_end = now() + interval '5 days' + interval '1 month', comp_until = null, discount_bp = 0,
  admin_restricted_at = null, pending_plan_id = null, pending_interval = null
where org_id = :org_b;
select throws_ok($$ select private.billing_quote('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    (select id from public.plans where code = 'pro'), 'month') $$,
  'P0001', 'Already paid ahead', 'a second period can''t be prepaid (upgrades stay priced right)');

update public.subscriptions set current_period_start = now() - interval '10 days',
  current_period_end = now() + interval '20 days' where org_id = :org_b;
select tests.login_as(:owner_b);
select throws_ok($$ select public.schedule_downgrade('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'business', 'month') $$,
  'P0001', 'Not a downgrade', 'a dearer plan can''t be scheduled for free');
select throws_ok($$ select public.schedule_downgrade('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'pro', 'year') $$,
  'P0001', 'Not a downgrade', 'month → year can''t be scheduled for free');
select lives_ok($$ select public.start_payment('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'business', 'month',
  'c0000000-0000-4000-8000-00000000b009') $$, 'org B quotes an upgrade');
select tests.logout();
select id as pay_s from public.billing_payments where client_uuid = 'c0000000-0000-4000-8000-00000000b009' \gset
update public.billing_payments set status = 'pending', submitted_at = now() where id = :'pay_s';
-- The paid period ends before the admin gets to it: the "keep the period" upgrade no longer applies.
update public.subscriptions set current_period_start = now() - interval '40 days',
  current_period_end = now() - interval '10 days' where org_id = :org_b;
select tests.login_as(:admin, 'aal2');
select throws_ok(format($$ select public.admin_approve_payment(%L) $$, :'pay_s'), 'P0001', 'Quote out of date',
  'a stale quote is not approved');
select lives_ok(format($$ select public.admin_reject_payment(%L, 'Quote out of date') $$, :'pay_s'), 'it is rejected');
select lives_ok($$ select public.admin_set_discount('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 10000, null) $$,
  '100% discount');
select tests.logout();
select tests.login_as(:owner_b);
select is(public.start_payment('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'pro', 'month',
  'c0000000-0000-4000-8000-00000000b010') ->> 'status', 'approved', 'a fully discounted renewal is approved at once');
select tests.logout();
select is(private.subscription_state(:org_b) ->> 'status', 'active', 'and the org stays active');
select is((select i.total from public.billing_invoices i join public.billing_payments b on b.id = i.payment_id
           where b.client_uuid = 'c0000000-0000-4000-8000-00000000b010'), 0::bigint, 'invoiced at 0');

select tests.login_as(:owner_b);
select throws_ok($$ select public.loss_prevention_summary('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', now() - interval '1 day', now()) $$,
  '42501', null, 'another org''s loss prevention: not allowed (its plan flag stays hidden)');
select tests.logout();
select ok(not has_function_privilege('authenticated', 'private.pos_sync_pull_v2(uuid, text, text, jsonb, integer)', 'execute'),
  'old sync pull stays closed');

select * from finish();
rollback;
