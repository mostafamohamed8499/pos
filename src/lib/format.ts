import { intlLocale, type Locale } from "@/i18n/config";

// Use these (or formatEgp / formatWeight) for every number or date shown in the UI.
// Never call Intl.* with a bare locale: see intlLocale().

export function formatNumber(value: number, locale: Locale, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(intlLocale(locale), options).format(value);
}

export function formatDateTime(
  value: Date | string,
  locale: Locale,
  options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" },
): string {
  return new Intl.DateTimeFormat(intlLocale(locale), { timeZone: "Africa/Cairo", ...options }).format(
    typeof value === "string" ? new Date(value) : value,
  );
}
