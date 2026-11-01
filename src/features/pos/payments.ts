// Split tender. A payment's amount is what it covers of the total; only cash can be
// handed over in excess (tendered), and the excess is change. Mirrors the payment rules
// of complete_order: Σ amount = total, non-cash never exceeds what is due.

export type PaymentMethod = "cash" | "card" | "instapay" | "wallet";

export const PAYMENT_METHODS: PaymentMethod[] = ["cash", "card", "instapay", "wallet"];

/** Cash handed over may exceed what's due by at most 2,000 EGP. */
export const MAX_CASH_OVER = 200_000;

/** "exchange": credit from a return applied to the new sale of an exchange (never cash). */
export type TenderMethod = PaymentMethod | "exchange";

export type TenderLine = {
  clientUuid: string;
  method: TenderMethod;
  amount: number;
  /** Cash only: what the customer handed over. */
  tendered: number | null;
  reference: string | null;
};

export function paidAmount(payments: TenderLine[]): number {
  return payments.reduce((a, p) => a + p.amount, 0);
}

export function remainingDue(total: number, payments: TenderLine[]): number {
  return Math.max(0, total - paidAmount(payments));
}

export function changeDue(payments: TenderLine[]): number {
  return payments.reduce((a, p) => a + (p.tendered != null ? p.tendered - p.amount : 0), 0);
}

/**
 * Adds a payment of `entered` piasters. Cash covers at most what is due and keeps the rest
 * as tendered (change); other methods are refused above what is due. Returns null when
 * nothing can be added (zero, nothing due, or non-cash over the remaining amount).
 */
export function addTender(
  total: number,
  payments: TenderLine[],
  method: PaymentMethod,
  entered: number,
  clientUuid: string,
  reference: string | null = null,
): TenderLine[] | null {
  const due = remainingDue(total, payments);
  if (!Number.isSafeInteger(entered) || entered <= 0 || due <= 0) return null;
  if (method === "cash") {
    // Guards against a scan or slip on the keypad turning into a huge "change".
    if (entered > due + MAX_CASH_OVER) return null;
    const amount = Math.min(entered, due);
    return [...payments, { clientUuid, method, amount, tendered: entered, reference: null }];
  }
  if (entered > due) return null;
  return [...payments, { clientUuid, method, amount: entered, tendered: null, reference: reference?.trim() || null }];
}
