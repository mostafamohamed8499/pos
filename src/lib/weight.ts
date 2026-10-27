import { intlLocale } from "@/i18n/config";
import { roundHalfUp, type Piasters } from "./money";

// Weight is always an integer number of grams.
export type Grams = number;

export const GRAMS_PER_KG = 1000;

/**
 * Price of a by-weight line: grams × price_per_kg / 1000, rounded half-up to the
 * nearest piaster. Must match the SQL used by the sales RPCs (Phase 3).
 */
export function weightLineTotal(grams: Grams, pricePerKg: Piasters): Piasters {
  if (!Number.isSafeInteger(grams) || grams <= 0) {
    throw new RangeError(`grams must be a positive integer, got ${grams}`);
  }
  if (!Number.isSafeInteger(pricePerKg) || pricePerKg < 0) {
    throw new RangeError(`pricePerKg must be a non-negative integer, got ${pricePerKg}`);
  }
  return roundHalfUp((grams * pricePerKg) / GRAMS_PER_KG);
}

/** Formats grams for display: 750 → "750 g", 1250 → "1.25 kg" (localized). */
export function formatWeight(grams: Grams, locale: "ar" | "en" = "ar"): string {
  const nf = (max: number) =>
    new Intl.NumberFormat(intlLocale(locale), { maximumFractionDigits: max });
  if (Math.abs(grams) < GRAMS_PER_KG) {
    return `${nf(0).format(grams)} ${locale === "ar" ? "جم" : "g"}`;
  }
  return `${nf(3).format(grams / GRAMS_PER_KG)} ${locale === "ar" ? "كجم" : "kg"}`;
}
