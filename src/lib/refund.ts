import { divRound } from "./pricing";
import type { Piasters } from "./money";

// Refunds. Mirrors private.refund_line / private.order_refundable
// (supabase/migrations/20261031000019_returns.sql); tests/unit/refund.test.ts and
// supabase/tests/13_returns.test.sql share the vectors. The server recomputes every line and
// refuses a return whose total differs, or more than was sold minus already returned.

export type RefundMethod = "cash" | "card" | "instapay" | "wallet" | "other";

/** Tenders in the order the refund split fills them when remainders tie. */
export const REFUND_METHODS: RefundMethod[] = ["cash", "card", "instapay", "wallet", "other"];

/**
 * The refund for returning `qty` of a line sold `sold` (pieces or grams) with `lineTotal`
 * (after discounts, tax included), of which `returnedQty` / `returnedAmount` came back already.
 * The last of the line takes the remainder, so Σ refunds never exceeds what was paid for it.
 */
export function refundLine(
  lineTotal: Piasters,
  sold: number,
  returnedQty: number,
  returnedAmount: Piasters,
  qty: number,
): Piasters {
  const left = lineTotal - returnedAmount;
  if (qty === sold - returnedQty) return left;
  return Math.min(Number(divRound(BigInt(lineTotal) * BigInt(qty), BigInt(sold))), left);
}

/** Pieces or grams still returnable on a line. */
export function returnable(sold: number, returnedQty: number): number {
  return Math.max(0, sold - returnedQty);
}

/**
 * Splits a refund across the tenders still refundable on the sale, in proportion (largest
 * remainder, ties in REFUND_METHODS order), never more than is left in a tender. Returns null
 * when the tenders can't cover it (then the refund goes to cash).
 */
export function allocateRefund(
  refundable: Partial<Record<RefundMethod, Piasters>>,
  total: Piasters,
): Array<{ method: RefundMethod; amount: Piasters }> | null {
  if (total <= 0) return [];
  const methods = REFUND_METHODS.filter((m) => (refundable[m] ?? 0) > 0);
  const pool = methods.reduce((a, m) => a + (refundable[m] ?? 0), 0);
  if (pool < total) return null;
  const shares = methods.map((m) => {
    const exact = BigInt(total) * BigInt(refundable[m] ?? 0);
    return { method: m, amount: Number(exact / BigInt(pool)), rem: exact % BigInt(pool) };
  });
  let left = total - shares.reduce((a, s) => a + s.amount, 0);
  const order = shares
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (a.s.rem === b.s.rem ? a.i - b.i : a.s.rem > b.s.rem ? -1 : 1));
  for (const { s } of order) {
    if (left === 0) break;
    if (s.amount < (refundable[s.method] ?? 0)) {
      s.amount += 1;
      left -= 1;
    }
  }
  return shares.filter((s) => s.amount > 0).map(({ method, amount }) => ({ method, amount }));
}
