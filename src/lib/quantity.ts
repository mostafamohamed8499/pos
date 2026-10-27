import type { Locale } from "@/i18n/config";
import { formatNumber } from "./format";
import { normalizeNumberInput } from "./numbers";
import { GRAMS_PER_KG, formatWeight } from "./weight";

export type SellBy = "unit" | "weight";

/**
 * Parses a typed quantity into base units: whole pieces for "unit",
 * kilograms (up to 3 decimals) → grams for "weight". Returns null if invalid.
 */
export function parseQuantity(input: string, sellBy: SellBy, { allowNegative = false } = {}): number | null {
  const normalized = normalizeNumberInput(input);
  const pattern = sellBy === "unit" ? /^-?\d+$/ : /^-?\d+(\.\d{1,3})?$/;
  if (!pattern.test(normalized)) return null;
  const negative = normalized.startsWith("-");
  if (negative && !allowNegative) return null;

  const [whole, fraction = ""] = normalized.replace("-", "").split(".");
  const value =
    sellBy === "unit" ? Number(whole) : Number(whole) * GRAMS_PER_KG + Number(fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(value)) return null;
  return negative ? -value : value;
}

/** Base units → the string a user would type (pieces, or kg for weight). For form defaults and exports. */
export function quantityToInput(base: number, sellBy: SellBy): string {
  if (sellBy === "unit") return String(base);
  const sign = base < 0 ? "-" : "";
  const abs = Math.abs(base);
  const kg = Math.floor(abs / GRAMS_PER_KG);
  const grams = abs % GRAMS_PER_KG;
  return grams === 0 ? `${sign}${kg}` : `${sign}${kg}.${String(grams).padStart(3, "0").replace(/0+$/, "")}`;
}

/** Display a quantity: "12" pieces or "1.25 kg" / "750 g". */
export function formatQuantity(base: number, sellBy: SellBy, locale: Locale): string {
  return sellBy === "unit" ? formatNumber(base, locale) : formatWeight(base, locale);
}
