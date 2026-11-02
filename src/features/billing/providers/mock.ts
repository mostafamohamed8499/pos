import { createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentProvider, ProviderEvent } from "./types";

// Test-only gateway. Charges are "pending" until a signed webhook says paid or failed; simulate()
// builds that webhook. Signature: header x-mock-signature "t=<unix seconds>,v1=<hex HMAC-SHA256 of
// `${t}.${body}`>" with BILLING_MOCK_SECRET; events older than 5 minutes are refused.

export const MOCK_SIGNATURE_HEADER = "x-mock-signature";
const TOLERANCE_S = 300;

function sign(secret: string, t: number, body: string): string {
  return createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
}

export function parseMockEvent(body: string): ProviderEvent | null {
  try {
    const e = JSON.parse(body) as Record<string, unknown>;
    if (typeof e.event_id !== "string" || typeof e.payment_id !== "string") return null;
    if (e.type !== "paid" && e.type !== "failed") return null;
    if (typeof e.amount !== "number" || !Number.isSafeInteger(e.amount)) return null;
    return {
      eventId: e.event_id,
      paymentId: e.payment_id,
      type: e.type,
      amount: e.amount,
      providerRef: typeof e.provider_ref === "string" ? e.provider_ref : undefined,
    };
  } catch {
    return null;
  }
}

/** Checks a body + signature header; the event when genuine and fresh, else null. */
export function verifyMockSignature(secret: string, body: string, header: string | null, nowS = Math.floor(Date.now() / 1000)) {
  if (!secret || !header) return null;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isSafeInteger(t) || Math.abs(nowS - t) > TOLERANCE_S || !/^[0-9a-f]{64}$/.test(parts.v1 ?? "")) return null;
  const expected = Buffer.from(sign(secret, t, body), "hex");
  const given = Buffer.from(parts.v1, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return parseMockEvent(body);
}

/** A signed webhook as the mock gateway would send it. */
export function simulateMockWebhook(
  secret: string,
  event: { eventId?: string; paymentId: string; type: "paid" | "failed"; amount: number; providerRef?: string },
  nowS = Math.floor(Date.now() / 1000),
) {
  const body = JSON.stringify({
    event_id: event.eventId ?? `evt_${crypto.randomUUID()}`,
    payment_id: event.paymentId,
    type: event.type,
    amount: event.amount,
    provider_ref: event.providerRef ?? `mock_${event.paymentId}`,
  });
  return { body, headers: { "content-type": "application/json", [MOCK_SIGNATURE_HEADER]: `t=${nowS},v1=${sign(secret, nowS, body)}` } };
}

export function mockProvider(secret: string): PaymentProvider {
  return {
    id: "mock",
    async createCharge(input) {
      return { kind: "pending", providerRef: `mock_${input.paymentId}` };
    },
    async verifyWebhook(request) {
      const body = await request.text();
      return verifyMockSignature(secret, body, request.headers.get(MOCK_SIGNATURE_HEADER));
    },
    async refund(input) {
      return { kind: "refunded", refundRef: `mock_refund_${input.paymentId}` };
    },
  };
}
