import { describe, expect, it } from "vitest";
import {
  addDays, averageTicket, businessDate, changeBp, compareRange, grossProfit, isoWeekday, lineCost, marginBp,
  netRevenue, reportRange,
} from "@/lib/business-day";

// Same vectors as supabase/tests/17_reports.test.sql (private.business_date / private.line_cost).
describe("businessDate", () => {
  const at = (iso: string) => new Date(iso);
  it.each([
    ["2026-06-10T23:59:00+03:00", 4, "2026-06-10"], // 23:59 is the same day
    ["2026-06-11T00:00:00+03:00", 4, "2026-06-10"], // midnight is still the day before
    ["2026-06-11T03:59:59+03:00", 4, "2026-06-10"],
    ["2026-06-11T04:00:00+03:00", 4, "2026-06-11"], // 04:00 starts the next day
    ["2026-06-11T00:00:00+03:00", 0, "2026-06-11"], // cutoff 0: calendar days
    ["2026-06-10T22:30:00Z", 4, "2026-06-10"], // 01:30 Cairo (summer time)
    ["2026-01-10T22:30:00Z", 0, "2026-01-11"], // 00:30 Cairo (winter)
    ["2026-10-29T23:30:00+03:00", 4, "2026-10-29"], // the DST day: both 23:30s
    ["2026-10-29T23:30:00+02:00", 4, "2026-10-29"],
  ])("%s with cutoff %i → %s", (iso, cutoff, day) => {
    expect(businessDate(at(iso), cutoff)).toBe(day);
  });
});

describe("lineCost", () => {
  it.each([
    ["unit", 3, 700, 2100],
    ["weight", 750, 38000, 28500],
    ["weight", 1, 500, 1], // 0.5 rounds half up
    ["weight", 1, 499, 0],
    ["weight", 333, 1001, 333],
  ] as const)("%s %i at %i → %i", (sellBy, qty, cost, expected) => {
    expect(lineCost(sellBy, qty, cost)).toBe(expected);
  });
  it("is unknown without a cost, never 0", () => {
    expect(lineCost("unit", 2, null)).toBeNull();
  });
});

describe("profit", () => {
  // Sale of 390 EGP (no tax) costing 307 EGP; a refund of 130 EGP of which 95 EGP of cost went back to stock.
  const s = { total: 39000, tax_total: 0, cost: 30700, refund_total: 13000, refund_tax: 0, returned_cost: 9500 };
  it("nets refunds and restocked cost", () => {
    expect(netRevenue(s)).toBe(26000);
    expect(grossProfit(s)).toBe(26000 - 21200);
    expect(marginBp(grossProfit(s), netRevenue(s))).toBe(1846);
  });
  it("takes tax out of revenue", () => {
    expect(netRevenue({ total: 2280, tax_total: 280, refund_total: 1140, refund_tax: 140 })).toBe(1000);
  });
  it("has no margin without revenue", () => {
    expect(marginBp(0, 0)).toBeNull();
  });
  it("averages tickets", () => {
    expect(averageTicket(1000, 3)).toBe(333);
    expect(averageTicket(1001, 2)).toBe(501);
    expect(averageTicket(0, 0)).toBeNull();
  });
  it("measures change", () => {
    expect(changeBp(150, 100)).toBe(5000);
    expect(changeBp(50, 100)).toBe(-5000);
    expect(changeBp(10, 0)).toBeNull();
  });
});

describe("ranges", () => {
  it("compares with the period just before", () => {
    expect(compareRange("2026-06-08", "2026-06-14", "prev")).toEqual({ from: "2026-06-01", to: "2026-06-07" });
    expect(compareRange("2026-03-01", "2026-03-01", "prev")).toEqual({ from: "2026-02-28", to: "2026-02-28" });
  });
  it("or with the same dates last year", () => {
    expect(compareRange("2028-02-01", "2028-02-29", "year")).toEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(compareRange("2026-01-01", "2026-01-31", "none")).toBeNull();
  });
  it("defaults to the last 7 business days, before the cutoff still yesterday", () => {
    const now = new Date("2026-06-11T02:00:00+03:00");
    expect(reportRange({}, 4, 7, now)).toEqual({ from: "2026-06-04", to: "2026-06-10", today: "2026-06-10" });
    expect(reportRange({}, 0, 7, now).today).toBe("2026-06-11");
  });
  it("cleans up the params", () => {
    const now = new Date("2026-06-11T12:00:00+03:00");
    expect(reportRange({ from: "2026-06-10", to: "2026-06-01" }, 4, 7, now)).toMatchObject({ from: "2026-06-01", to: "2026-06-10" });
    expect(reportRange({ from: "2024-01-01", to: "2026-06-10" }, 4, 7, now).from).toBe(addDays("2026-06-10", -366));
    expect(reportRange({ from: "bad", to: "2026-13-40" }, 4, 7, now)).toMatchObject({ from: "2026-06-05", to: "2026-06-11" });
  });
  it("numbers weekdays like isodow", () => {
    expect(isoWeekday("2026-06-08")).toBe(1); // Monday
    expect(isoWeekday("2026-06-14")).toBe(7); // Sunday
  });
});
