import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatWeight } from "@/lib/weight";
import type { ColumnKind, ReportCell } from "./table";

/** A report value as text, in the UI language (Western digits). */
export function formatCell(value: ReportCell, kind: ColumnKind, locale: Locale): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string" && kind !== "date" && kind !== "datetime") return value;
  const n = Number(value);
  switch (kind) {
    case "egp":
      return formatEgp(n, locale);
    case "grams":
      return formatWeight(n, locale);
    case "count":
      return formatNumber(n, locale);
    case "percent":
      return formatNumber(n / 10000, locale, { style: "percent", maximumFractionDigits: 1 });
    case "change":
      return formatNumber(n / 10000, locale, { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });
    case "date":
      return formatDateTime(`${value}T12:00:00Z`, locale, { dateStyle: "medium", timeZone: "UTC" });
    case "datetime":
      return formatDateTime(String(value), locale);
    default:
      return String(value);
  }
}

/** Excel cell: real numbers in EGP / kg / fractions with a number format, text otherwise. */
export function excelCell(value: ReportCell, kind: ColumnKind, locale: Locale) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  switch (kind) {
    case "egp":
      return { type: Number, value: n / 100, format: "#,##0.00" };
    case "grams":
      return { type: Number, value: n / 1000, format: "#,##0.000" };
    case "count":
      return { type: Number, value: n, format: "#,##0" };
    case "percent":
    case "change":
      return { type: Number, value: n / 10000, format: "0.0%" };
    case "date":
      return { type: String, value: String(value) };
    case "datetime":
      return { type: String, value: formatDateTime(String(value), locale) };
    default:
      // Written as a string cell: Excel never runs it as a formula (only CSV needs escaping).
      return { type: String, value: String(value) };
  }
}
