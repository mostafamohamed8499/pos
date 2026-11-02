import { intlLocale } from "@/i18n/config";
import type { Piasters } from "./money";

// Report definitions. Mirrors private.business_date / private.line_cost in
// supabase/migrations/20261103000023_reports.sql; both are tested with the same vectors
// (tests/unit/reports.test.ts and supabase/tests/17_reports.test.sql).

export const REPORT_TZ = "Africa/Cairo";
export const MAX_CUTOFF_HOUR = 6;
/** Longest range a report accepts (days between from and to). */
export const MAX_RANGE_DAYS = 366;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Local (Cairo) "YYYY-MM-DD" and hour of a moment. */
function cairoParts(at: Date): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat(intlLocale("en"), {
    timeZone: REPORT_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Local (Cairo) hour 0–23 of a moment. */
export function cairoHour(at: Date): number {
  return cairoParts(at).hour;
}

/** "YYYY-MM-DD" plus n days (n may be negative). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Days from a to b ("YYYY-MM-DD"), b − a. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function isDay(value: unknown): value is string {
  return typeof value === "string" && DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** Business date of a moment: the Cairo date of (local time − cutoff hours). Cutoff: whole hours 0–6. */
export function businessDate(at: Date, cutoffHour: number): string {
  const { day, hour } = cairoParts(at);
  return hour < cutoffHour ? addDays(day, -1) : day;
}

/** Day of the week of a business date, ISO (1 = Monday … 7 = Sunday), as the SQL `isodow`. */
export function isoWeekday(day: string): number {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

/** Cost of a line: pieces × unit cost, or round_half_up(grams × cost per kg / 1000). null = unknown. */
export function lineCost(sellBy: "unit" | "weight", quantity: number, unitCost: Piasters | null): Piasters | null {
  if (unitCost == null) return null;
  if (sellBy === "weight") return Number((BigInt(quantity) * BigInt(unitCost) * BigInt(2) + BigInt(1000)) / BigInt(2000));
  return quantity * unitCost;
}

/** The sums every sales report returns (piasters). */
export type SalesSums = {
  total: number; tax_total: number; cost: number;
  refund_total: number; refund_tax: number; returned_cost: number;
};

/** Sales minus refunds, tax included. */
export function netSales(s: Pick<SalesSums, "total" | "refund_total">): Piasters {
  return s.total - s.refund_total;
}

/** Revenue ex tax after refunds: (total − tax) − (refunds − refund tax). */
export function netRevenue(s: Omit<SalesSums, "cost" | "returned_cost">): Piasters {
  return s.total - s.tax_total - (s.refund_total - s.refund_tax);
}

/** Gross profit: net revenue ex tax − (cost of what was sold − cost of what came back to stock). */
export function grossProfit(s: SalesSums): Piasters {
  return netRevenue(s) - (s.cost - s.returned_cost);
}

/** Margin in basis points of net revenue (null when there is no revenue). */
export function marginBp(profit: Piasters, revenue: Piasters): number | null {
  if (revenue === 0) return null;
  return Math.round((profit * 10000) / revenue);
}

/** Average ticket: sales total / orders, rounded half up (null with no orders). */
export function averageTicket(total: Piasters, orders: number): Piasters | null {
  if (orders <= 0) return null;
  return Math.round(total / orders);
}

/** Change from previous to current, in basis points (null when there is nothing to compare with). */
export function changeBp(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) * 10000) / Math.abs(previous));
}

export type Compare = "prev" | "year" | "none";

/** The range a report is compared with: the same number of days just before, or the same dates a year earlier. */
export function compareRange(from: string, to: string, mode: Compare): { from: string; to: string } | null {
  if (mode === "none") return null;
  if (mode === "year") {
    const shift = (day: string) => {
      const [y, m, d] = day.split("-").map(Number);
      // 29 Feb → 28 Feb.
      const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
      return `${String(y - 1).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
    };
    return { from: shift(from), to: shift(to) };
  }
  const len = daysBetween(from, to) + 1;
  return { from: addDays(from, -len), to: addDays(to, -len) };
}

/** Business-date range from URL params, defaulting to the last `days` business days ending today. */
export function reportRange(
  params: Record<string, string | string[] | undefined>,
  cutoffHour: number,
  days = 7,
  now = new Date(),
): { from: string; to: string; today: string } {
  const today = businessDate(now, cutoffHour);
  let from = isDay(params.from) ? params.from : addDays(today, -(days - 1));
  let to = isDay(params.to) ? params.to : today;
  if (to < from) [from, to] = [to, from];
  if (daysBetween(from, to) > MAX_RANGE_DAYS) from = addDays(to, -MAX_RANGE_DAYS);
  return { from, to, today };
}
