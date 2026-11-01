import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { formatEgp, parseEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import type { Discount } from "@/lib/pricing";
import type { PosVariant } from "./types";

/** "لوز" or "بن برازيلي - فاتح" in the UI language. */
export function variantLabel(v: PosVariant, locale: Locale): string {
  const product = (locale === "en" && v.nameEn) || v.nameAr;
  const variant = (locale === "en" && v.variantNameEn) || v.variantNameAr;
  return variant ? `${product} - ${variant}` : product;
}

/** Price shown on a tile: "10.00 ج.م" or "480.00 ج.م / كجم". */
export function unitPriceLabel(v: PosVariant, locale: Locale, perKg: string): string {
  const price = formatEgp(v.unitPrice, locale);
  return v.sellBy === "weight" ? `${price} / ${perKg}` : price;
}

/** Typed discount: percent with up to 2 decimals (→ basis points), or EGP (→ piasters). */
export function parseDiscountInput(kind: Discount["kind"], input: string): Discount | null {
  if (kind === "amount") {
    const value = parseEgp(input);
    return value === null ? null : { kind, value };
  }
  const s = normalizeNumberInput(input);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const value = Math.round(Number(s) * 100);
  return value <= 10000 ? { kind, value } : null;
}

export function discountToInput(d: Discount | null): string {
  if (!d) return "";
  return d.kind === "percent" ? String(d.value / 100) : (d.value / 100).toFixed(2).replace(/\.00$/, "");
}

export function formatDiscount(d: Discount, locale: Locale): string {
  return d.kind === "percent"
    ? `${formatNumber(d.value / 100, locale, { maximumFractionDigits: 2 })}%`
    : formatEgp(d.value, locale);
}

/** complete_order / approval error hints that have their own message under pos.errors. */
export const KNOWN_ERRORS = [
  "not_allowed",
  "not_permitted",
  "over_return",
  "invalid_refund",
  "order_not_found",
  "drawer_handover",
  "already_closed",
  "register_unavailable",
  "shift_not_open",
  "variant_unavailable",
  "price_changed",
  "totals_mismatch",
  "payment_mismatch",
  "invalid_payment",
  "invalid_quantity",
  "invalid_discount",
  "scale_label_invalid",
  "approval_required",
  "customer_not_found",
  "receipt_number_taken",
  "duplicate_request",
  "note_too_long",
  "invalid_payload",
  "replay_mismatch",
  "storage_failed",
  "price_unknown",
  "bad_proof",
  "conflict",
  "not_owner",
  "gone",
  "customer_rejected",
  "unknown_device",
  "too_many",
  "network",
  "unexpected",
] as const;

export type KnownError = (typeof KNOWN_ERRORS)[number];

/** No hint and no server code means the request never got an answer: the only case worth a blind retry. */
export function errorKey(hint: string | null, code: string | null = null): KnownError {
  if (hint && (KNOWN_ERRORS as readonly string[]).includes(hint)) return hint as KnownError;
  return code ? "unexpected" : "network";
}
