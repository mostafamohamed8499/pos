// One interface for every way an org pays. "manual" (bank transfer / InstaPay / wallet with a receipt a
// super admin approves) and "mock" (tests) exist now; Paymob is added later as another implementation
// registered in ./index.ts, without touching the rest of billing.

export type ProviderId = "manual" | "mock";

export type PaymentInstructions = {
  instapay?: string;
  wallet?: string;
  bank?: { name?: string; account?: string; iban?: string; holder?: string };
  note_ar?: string;
  note_en?: string;
};

export type ChargeInput = {
  paymentId: string;
  orgId: string;
  /** Piasters, VAT included. */
  total: number;
  currency: "EGP";
  description: string;
  instructions: PaymentInstructions;
};

export type ChargeResult =
  /** The owner pays outside the app and uploads a receipt. */
  | { kind: "instructions"; instructions: PaymentInstructions }
  /** The provider confirms by webhook (a hosted page URL when a real gateway has one). */
  | { kind: "pending"; providerRef: string; redirectUrl?: string };

export type ProviderEvent = {
  eventId: string;
  paymentId: string;
  type: "paid" | "failed";
  /** Piasters, as the provider reports it: must equal the payment's total. */
  amount: number;
  providerRef?: string;
};

export type RefundInput = { paymentId: string; providerRef: string | null; amount: number };
export type RefundResult = { kind: "manual" } | { kind: "refunded"; refundRef: string } | { kind: "failed"; error: string };

export interface PaymentProvider {
  id: ProviderId;
  createCharge(input: ChargeInput): Promise<ChargeResult>;
  /** The event if the request is genuine (signature, freshness), else null. */
  verifyWebhook(request: Request): Promise<ProviderEvent | null>;
  refund(input: RefundInput): Promise<RefundResult>;
}
