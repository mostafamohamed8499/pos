import { divRound } from "./pricing";
import type { Piasters } from "./money";

// Subscription money and the till's view of the billing state. Mirrors private.prorate_upgrade /
// private.prorate_credit / private.billing_amounts in supabase/migrations/20261105000026_billing.sql;
// both are tested with the same vectors (tests/unit/billing.test.ts and supabase/tests/19_billing.test.sql).
// The server computes every quote; the app only shows it.

const DAY_MS = 24 * 60 * 60 * 1000;

/** round_half_up(a × b / c) for non-negative integers; 0 when c ≤ 0. */
export function mulDivHalfUp(a: number, b: number, c: number): number {
  if (c <= 0) return 0;
  return Number(divRound(BigInt(a) * BigInt(b), BigInt(c)));
}

const clampDays = (left: number, total: number) => Math.min(Math.max(left, 0), total);

/** Same-interval upgrade: the price difference for the days left of the period. */
export function prorateUpgrade(oldPrice: Piasters, newPrice: Piasters, daysLeft: number, daysTotal: number): Piasters {
  return mulDivHalfUp(Math.max(newPrice - oldPrice, 0), clampDays(daysLeft, daysTotal), daysTotal);
}

/** Unused part of the current period, credited when the interval changes. */
export function prorateCredit(oldPrice: Piasters, daysLeft: number, daysTotal: number): Piasters {
  return mulDivHalfUp(oldPrice, clampDays(daysLeft, daysTotal), daysTotal);
}

export type BillingAmounts = { charge: Piasters; discount: Piasters; subtotal: Piasters; vat: Piasters; total: Piasters };

/** Discount on the charge, then VAT on what is left. */
export function billingAmounts(charge: Piasters, discountBp: number, vatBp: number): BillingAmounts {
  const c = Math.max(charge, 0);
  const discount = mulDivHalfUp(c, discountBp, 10000);
  const subtotal = c - discount;
  const vat = mulDivHalfUp(subtotal, vatBp, 10000);
  return { charge: c, discount, subtotal, vat, total: subtotal + vat };
}

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "restricted" | "canceled";

/** What pos_sync_pull sends (billing) and the till keeps in its config. */
export type CachedBilling = {
  status: SubscriptionStatus;
  restrict_at: string | null;
  grace_ends_at: string | null;
  through: string | null;
  admin_restricted: boolean;
  server_now: string;
};

export type TillBillingState =
  | { kind: "ok" }
  /** Within 3 days of restriction (past_due grace or a paid period about to end). */
  | { kind: "warning"; restrictAt: string; daysLeft: number }
  | { kind: "restricted" };

/**
 * The till's view at deviceNow. A clock set back can't buy time: "now" is never earlier than the
 * last server time the till saw. An admin restriction or a lapsed subscription blocks at restrict_at.
 */
export function tillBillingState(billing: CachedBilling | null | undefined, deviceNow: number): TillBillingState {
  if (!billing || !billing.restrict_at) return { kind: "ok" };
  const now = Math.max(deviceNow, Date.parse(billing.server_now) || 0);
  const restrictAt = Date.parse(billing.restrict_at);
  if (billing.status === "restricted" || billing.status === "canceled" || now >= restrictAt) {
    return { kind: "restricted" };
  }
  const left = restrictAt - now;
  if (left <= 3 * DAY_MS) {
    return { kind: "warning", restrictAt: billing.restrict_at, daysLeft: Math.max(1, Math.ceil(left / DAY_MS)) };
  }
  return { kind: "ok" };
}

/** The newest billing state, never with an older server time than the till already saw (clock set back). */
export function mergeBilling(previous: CachedBilling | null | undefined, next: CachedBilling | null | undefined): CachedBilling | null {
  if (next === undefined) return previous ?? null;
  if (!next) return null;
  const seen = Math.max(previous ? Date.parse(previous.server_now) || 0 : 0, Date.parse(next.server_now) || 0);
  return { ...next, server_now: new Date(seen).toISOString() };
}

/** Whole days until a date, rounded up; 0 once it has passed. */
export function daysUntil(at: string, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(at) - now) / DAY_MS));
}
