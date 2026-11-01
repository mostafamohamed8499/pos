import type { Piasters } from "./money";

// Drawer math. Mirrors private.counted_cash / private.breakdown_digest / private.shift_totals
// (supabase/migrations/20261031000018_shifts_cash.sql); tests/unit/shift-math.test.ts and
// supabase/tests/12_shifts_cash.test.sql share the vectors. The server's expected cash is the
// authoritative one; the till computes the same to decide whether a count needs an approval.

/** EGP notes and coins, in piasters, largest first. */
export const EGP_DENOMINATIONS: Piasters[] = [20000, 10000, 5000, 2000, 1000, 500, 100, 50, 25];

/** Piasters → how many of that note or coin are in the drawer. */
export type CashBreakdown = Record<string, number>;

/** Σ denomination × count, or null when a key is not an EGP denomination or a count is invalid. */
export function countedCash(breakdown: CashBreakdown): Piasters | null {
  let total = 0;
  for (const [key, count] of Object.entries(breakdown)) {
    if (!/^[0-9]{1,6}$/.test(key) || !EGP_DENOMINATIONS.includes(Number(key))) return null;
    if (!Number.isSafeInteger(count) || count < 0 || count > 100000) return null;
    total += Number(key) * count;
  }
  return total;
}

/** What the close signature covers: "<piasters>:<count>" largest first (same as SQL). */
export function breakdownDigest(breakdown: CashBreakdown): string {
  return Object.keys(breakdown)
    .sort((a, b) => Number(b) - Number(a))
    .map((k) => `${k}:${breakdown[k]}`)
    .join(";");
}

/** Only the denominations with a count, so the payload (and its signature) stays small. */
export function compactBreakdown(breakdown: CashBreakdown): CashBreakdown {
  const out: CashBreakdown = {};
  for (const d of EGP_DENOMINATIONS) {
    const n = breakdown[String(d)] ?? 0;
    if (n > 0) out[String(d)] = n;
  }
  return out;
}

export type DrawerFlows = {
  openingCash: Piasters;
  cashSales: Piasters;
  cashRefunds: Piasters;
  payIns: Piasters;
  payOuts: Piasters;
  expenses: Piasters;
};

/** opening + cash sales − cash refunds + pay-ins − pay-outs − expenses (may be below zero). */
export function expectedCash(f: DrawerFlows): Piasters {
  return f.openingCash + f.cashSales - f.cashRefunds + f.payIns - f.payOuts - f.expenses;
}

/** counted − expected: above zero the drawer is over, below zero it is short. */
export function cashVariance(counted: Piasters, expected: Piasters): Piasters {
  return counted - expected;
}

/** Needs an owner/manager approval to close cleanly. */
export function varianceNeedsApproval(variance: Piasters, threshold: Piasters): boolean {
  return Math.abs(variance) > threshold;
}
