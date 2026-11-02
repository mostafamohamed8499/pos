import { describe, expect, it } from "vitest";
import { billingAmounts, mergeBilling, prorateCredit, prorateUpgrade, tillBillingState, type CachedBilling } from "@/lib/billing";

// Same vectors as supabase/tests/19_billing.test.sql (private.prorate_upgrade / prorate_credit /
// billing_amounts). Keep them in sync.
export const UPGRADE_VECTORS: [number, number, number, number, number][] = [
  // old, new, days left, days total → charge
  [30000, 60000, 15, 30, 15000],
  [30000, 60000, 17, 31, 16452],
  [30000, 60000, 0, 30, 0],
  [60000, 30000, 10, 30, 0],
  [30000, 60001, 1, 30, 1000],
  [1, 2, 1, 2, 1],
  [30000, 60000, 45, 30, 30000],
];
export const CREDIT_VECTORS: [number, number, number, number][] = [
  // old, days left, days total → credit
  [30000, 10, 30, 10000],
  [30000, 31, 30, 30000],
  [29999, 15, 30, 15000],
  [300000, 200, 365, 164384],
];
export const AMOUNT_VECTORS: [number, number, number, [number, number, number, number, number]][] = [
  // charge, discount bp, vat bp → [charge, discount, subtotal, vat, total]
  [60000, 0, 1400, [60000, 0, 60000, 8400, 68400]],
  [60000, 2500, 1400, [60000, 15000, 45000, 6300, 51300]],
  [16452, 0, 1400, [16452, 0, 16452, 2303, 18755]],
  [5, 1000, 1400, [5, 1, 4, 1, 5]],
  [-100, 0, 1400, [0, 0, 0, 0, 0]],
  [60000, 10000, 1400, [60000, 60000, 0, 0, 0]],
];

describe("proration (same as private.prorate_upgrade / prorate_credit)", () => {
  it.each(UPGRADE_VECTORS)("upgrade %i → %i with %i/%i days = %i", (o, n, l, t, want) =>
    expect(prorateUpgrade(o, n, l, t)).toBe(want),
  );
  it.each(CREDIT_VECTORS)("credit %i with %i/%i days = %i", (o, l, t, want) =>
    expect(prorateCredit(o, l, t)).toBe(want),
  );
  it("never loses precision on large prices", () => {
    expect(prorateUpgrade(0, 9_000_000_000, 1, 3)).toBe(3_000_000_000);
  });
});

describe("billing amounts (same as private.billing_amounts)", () => {
  it.each(AMOUNT_VECTORS)("charge %i, discount %i bp, VAT %i bp", (charge, d, v, [c, disc, sub, vat, total]) =>
    expect(billingAmounts(charge, d, v)).toEqual({ charge: c, discount: disc, subtotal: sub, vat, total }),
  );
});

describe("till billing state", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-11-10T10:00:00Z");
  const billing = (over: Partial<CachedBilling> = {}): CachedBilling => ({
    status: "past_due",
    restrict_at: new Date(now + 5 * DAY).toISOString(),
    grace_ends_at: new Date(now + 5 * DAY).toISOString(),
    through: new Date(now - 2 * DAY).toISOString(),
    admin_restricted: false,
    server_now: new Date(now - DAY).toISOString(),
    ...over,
  });

  it("sells normally with no billing data or far from restriction", () => {
    expect(tillBillingState(null, now)).toEqual({ kind: "ok" });
    expect(tillBillingState(billing(), now)).toEqual({ kind: "ok" });
  });
  it("warns within 3 days of restriction (grace still sells)", () => {
    expect(tillBillingState(billing(), now + 3 * DAY)).toMatchObject({ kind: "warning", daysLeft: 2 });
    expect(tillBillingState(billing(), now + 5 * DAY - 1000)).toMatchObject({ kind: "warning", daysLeft: 1 });
  });
  it("blocks at restrict_at, offline, from the cached schedule", () => {
    expect(tillBillingState(billing(), now + 5 * DAY)).toEqual({ kind: "restricted" });
  });
  it("blocks at once when the server already said restricted", () => {
    expect(tillBillingState(billing({ status: "restricted" }), now)).toEqual({ kind: "restricted" });
  });
  it("a pull keeps the latest server time seen and takes the new schedule", () => {
    const older = billing({ server_now: new Date(now + DAY).toISOString() });
    const paid = billing({ status: "active", restrict_at: new Date(now + 40 * DAY).toISOString(), server_now: new Date(now).toISOString() });
    expect(mergeBilling(older, paid)).toMatchObject({ status: "active", server_now: new Date(now + DAY).toISOString() });
    expect(mergeBilling(older, undefined)).toBe(older);
    expect(mergeBilling(older, null)).toBeNull();
  });
  it("a clock set back can't extend grace", () => {
    const seen = billing({ server_now: new Date(now + 6 * DAY).toISOString() });
    expect(tillBillingState(seen, now - 30 * DAY)).toEqual({ kind: "restricted" });
  });
});

describe("payment providers", async () => {
  const { mockProvider, simulateMockWebhook, verifyMockSignature, MOCK_SIGNATURE_HEADER } = await import(
    "@/features/billing/providers/mock"
  );
  const { manualProvider } = await import("@/features/billing/providers/manual");
  const SECRET = "s".repeat(40);
  const PAY = "c0000000-0000-4000-8000-000000000001";
  const req = (body: string, headers: Record<string, string>) =>
    new Request("http://x/api/billing/webhook/mock", { method: "POST", body, headers });

  it("mock: a signed webhook is genuine", async () => {
    const { body, headers } = simulateMockWebhook(SECRET, { paymentId: PAY, type: "paid", amount: 68400, eventId: "e1" });
    await expect(mockProvider(SECRET).verifyWebhook(req(body, headers))).resolves.toMatchObject({
      eventId: "e1",
      paymentId: PAY,
      type: "paid",
      amount: 68400,
    });
  });
  it("mock: a tampered body, another secret or no signature is refused", async () => {
    const { body, headers } = simulateMockWebhook(SECRET, { paymentId: PAY, type: "paid", amount: 68400 });
    const tampered = body.replace("68400", "1");
    await expect(mockProvider(SECRET).verifyWebhook(req(tampered, headers))).resolves.toBeNull();
    await expect(mockProvider("x".repeat(40)).verifyWebhook(req(body, headers))).resolves.toBeNull();
    await expect(mockProvider(SECRET).verifyWebhook(req(body, {}))).resolves.toBeNull();
  });
  it("mock: an old signature (replay after 5 minutes) is refused", () => {
    const t = 1_800_000_000;
    const { body, headers } = simulateMockWebhook(SECRET, { paymentId: PAY, type: "failed", amount: 1 }, t);
    expect(verifyMockSignature(SECRET, body, headers[MOCK_SIGNATURE_HEADER], t + 299)).not.toBeNull();
    expect(verifyMockSignature(SECRET, body, headers[MOCK_SIGNATURE_HEADER], t + 301)).toBeNull();
  });
  it("mock: charges wait for the webhook; refunds are simulated", async () => {
    const p = mockProvider(SECRET);
    const charge = await p.createCharge({ paymentId: PAY, orgId: PAY, total: 1, currency: "EGP", description: "x", instructions: {} });
    expect(charge).toEqual({ kind: "pending", providerRef: `mock_${PAY}` });
    await expect(p.refund({ paymentId: PAY, providerRef: null, amount: 1 })).resolves.toMatchObject({ kind: "refunded" });
  });
  it("manual: instructions, no webhooks, refunds by hand", async () => {
    const instructions = { instapay: "shop@instapay" };
    await expect(
      manualProvider.createCharge({ paymentId: PAY, orgId: PAY, total: 1, currency: "EGP", description: "x", instructions }),
    ).resolves.toEqual({ kind: "instructions", instructions });
    await expect(manualProvider.verifyWebhook(req("{}", {}))).resolves.toBeNull();
    await expect(manualProvider.refund({ paymentId: PAY, providerRef: null, amount: 1 })).resolves.toEqual({ kind: "manual" });
  });
});
