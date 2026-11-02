import type { PaymentInstructions } from "./providers/types";
import type { SubscriptionStatus } from "@/lib/billing";

export const RECEIPTS_BUCKET = "billing-receipts";
export const RECEIPT_TYPES = ["image/webp", "image/jpeg", "image/png", "application/pdf"];
export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

/** Hints the billing RPCs raise; each has a billing.errors.* message. */
export const BILLING_ERRORS = [
  "payment_open",
  "use_downgrade",
  "downgrade_over_limits",
  "duplicate_reference",
  "duplicate_receipt",
  "receipt_missing",
  "quote_expired",
  "bad_reference",
  "not_awaiting_receipt",
  "not_pending",
  "nothing_to_pay",
  "plan_unavailable",
  "provider_unavailable",
  "already_prepaid",
  "not_a_downgrade",
  "gateway_in_progress",
] as const;

export type Interval = "month" | "year";
export type LimitKey = "max_stores" | "max_registers" | "max_users";
export const LIMIT_KEYS: LimitKey[] = ["max_stores", "max_registers", "max_users"];
export const FEATURE_KEYS = ["reports_export", "loss_prevention"] as const;

/** private.billing_quote */
export type Quote = {
  kind: "new" | "renewal" | "upgrade";
  plan_code: string;
  plan_name_ar: string;
  plan_name_en: string;
  interval: Interval;
  from_plan_code: string;
  price: number;
  credit: number;
  days_left: number;
  days_total: number;
  start_mode: "keep" | "continue" | "now";
  period_start: string;
  period_end: string;
  charge: number;
  discount: number;
  discount_bp: number;
  subtotal: number;
  vat: number;
  vat_bp: number;
  total: number;
};

export type PlanRow = {
  id: string;
  code: string;
  name_ar: string;
  name_en: string;
  price_monthly: number;
  price_yearly: number;
  limits: Partial<Record<LimitKey | "max_products", number>>;
  features: Record<string, boolean>;
};

/** private.subscription_state */
export type SubscriptionState = {
  status: SubscriptionStatus;
  in_trial: boolean;
  comp: boolean;
  paid_through: string;
  through: string;
  grace_ends_at: string | null;
  restrict_at: string;
  admin_restricted: boolean;
  admin_restricted_reason: string | null;
  trial_ends_at: string | null;
  period_start: string | null;
  period_end: string | null;
  plan_id: string;
  plan_code: string;
  plan_name_ar: string;
  plan_name_en: string;
  interval: Interval;
  limits: PlanRow["limits"];
  features: Record<string, boolean>;
  pending_plan_code: string | null;
  pending_interval: Interval | null;
  discount_bp: number;
  comp_until: string | null;
};

export type PaymentRow = {
  id: string;
  kind: Quote["kind"];
  billing_interval: Interval;
  quote: Partial<Quote>;
  subtotal: number;
  vat_amount: number;
  total: number;
  provider: string;
  method: "instapay" | "wallet" | "bank" | null;
  reference: string | null;
  status: "awaiting_receipt" | "pending" | "approved" | "rejected" | "canceled" | "refunded";
  reject_reason: string | null;
  quote_expires_at: string;
  submitted_at: string | null;
  created_at: string;
};

/** public.billing_overview */
export type BillingOverview = {
  state: SubscriptionState;
  usage: Record<LimitKey, number>;
  plans: PlanRow[];
  open_payment: PaymentRow | null;
  instructions: PaymentInstructions;
  vat_rate_bp: number;
  providers: string[];
};

export type InvoiceRow = { id: string; number: string; issued_at: string; total: number; payment_id: string };
