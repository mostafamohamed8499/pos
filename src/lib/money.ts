import { intlLocale } from "@/i18n/config";

// Money is always an integer number of piasters (1 EGP = 100 piasters).
// Never use floating-point EGP values for arithmetic; convert only at the edges.

export type Piasters = number;

export const PIASTERS_PER_EGP = 100;

function assertSafeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer, got ${value}`);
  }
}

/** Rounds a non-integer piaster amount to the nearest piaster, halves away from zero. */
export function roundHalfUp(value: number): Piasters {
  return Math.sign(value) * Math.round(Math.abs(value));
}

/** Parses user input like "12.5" into piasters. Also accepts Arabic-Indic digits typed on an Arabic keyboard. */
export function parseEgp(input: string): Piasters | null {
  const normalized = input
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[٫,]/g, ".");
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null;
  const [whole, fraction = ""] = normalized.split(".");
  const piasters = Number(whole) * PIASTERS_PER_EGP + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(piasters) ? piasters : null;
}

/** Formats piasters as a localized EGP amount with Western digits, e.g. "12.50 ج.م.‏" or "EGP 12.50". */
export function formatEgp(piasters: Piasters, locale: "ar" | "en" = "ar"): string {
  assertSafeInteger(piasters, "piasters");
  return new Intl.NumberFormat(intlLocale(locale), {
    style: "currency",
    currency: "EGP",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(piasters / PIASTERS_PER_EGP);
}
