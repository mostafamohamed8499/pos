import { describe, expect, it } from "vitest";
import { discountAmount, divRound, gramsForPrice, needsApproval, priceOrder, weightGross } from "@/lib/pricing";
import { weightLineTotal } from "@/lib/weight";

// Same vectors as supabase/tests/09_sales.test.sql (private.price_order). Keep them in sync.
describe("divRound / weightGross", () => {
  it("rounds half up", () => {
    expect(divRound(BigInt(5005), BigInt(10))).toBe(BigInt(501));
    expect(divRound(BigInt(5004), BigInt(10))).toBe(BigInt(500));
  });
  it("prices weight lines like the database and weightLineTotal", () => {
    for (const [g, ppk, want] of [[125, 4004, 501], [333, 4004, 1333], [999, 4004, 4000], [1, 4004, 4]]) {
      expect(weightGross(g, ppk)).toBe(want);
      expect(weightLineTotal(g, ppk)).toBe(want);
    }
  });
  it("derives grams from a price label", () => {
    expect(gramsForPrice(5000, 4004)).toBe(1249);
    expect(gramsForPrice(5000, 0)).toBe(0);
  });
});

describe("priceOrder", () => {
  it("V1: splits the order discount by largest remainder, ties to the first line", () => {
    const r = priceOrder([{ gross: 1000 }, { gross: 1000 }, { gross: 1000 }], { kind: "amount", value: 100 }, true);
    expect(r.lines.map((l) => l.orderDiscountShare)).toEqual([34, 33, 33]);
    expect(r.lines.map((l) => l.lineTotal)).toEqual([966, 967, 967]);
    expect(r).toMatchObject({ subtotal: 3000, orderDiscount: 100, discountTotal: 100, total: 2900 });
  });
  it("V2: line percent then order percent", () => {
    const r = priceOrder([{ gross: 501, discount: { kind: "percent", value: 1000 } }], { kind: "percent", value: 500 }, true);
    expect(r.lines[0]).toEqual({ gross: 501, lineDiscount: 50, orderDiscountShare: 23, tax: 0, lineTotal: 428 });
    expect(r).toMatchObject({ lineDiscountTotal: 50, orderDiscount: 23, discountTotal: 73, total: 428 });
  });
  it("V3: equal remainders go to the earlier line", () => {
    const r = priceOrder([{ gross: 999 }, { gross: 1 }], { kind: "amount", value: 500 }, true);
    expect(r.lines.map((l) => [l.orderDiscountShare, l.lineTotal])).toEqual([[500, 499], [0, 1]]);
  });
  it("V4: VAT included or added", () => {
    expect(priceOrder([{ gross: 1140, taxRateBp: 1400 }], null, true).lines[0]).toMatchObject({ tax: 140, lineTotal: 1140 });
    expect(priceOrder([{ gross: 1140, taxRateBp: 1400 }], null, false).lines[0]).toMatchObject({ tax: 160, lineTotal: 1300 });
  });
  it("V5: 100% order discount", () => {
    const r = priceOrder([{ gross: 700 }, { gross: 300 }], { kind: "percent", value: 10000 }, true);
    expect(r.total).toBe(0);
    expect(r.lines.map((l) => l.orderDiscountShare)).toEqual([700, 300]);
  });
  it("V6: amount discount capped at the line", () => {
    const r = priceOrder([{ gross: 500, discount: { kind: "amount", value: 900 } }], { kind: "percent", value: 1000 }, true);
    expect(r).toMatchObject({ lineDiscountTotal: 500, orderDiscount: 0, total: 0 });
  });
  it("V7: 10% of 5 piasters rounds up to 1", () => {
    expect(priceOrder([{ gross: 5, discount: { kind: "percent", value: 1000 } }], null, true).total).toBe(4);
  });
  it("matches the complete_order rounding case (2834 → 2730)", () => {
    const r = priceOrder(
      [{ gross: 501 }, { gross: 1333 }, { gross: 1000, discount: { kind: "amount", value: 50 } }],
      { kind: "amount", value: 54 },
      true,
    );
    expect(r.lines.map((l) => l.lineTotal)).toEqual([491, 1307, 932]);
    expect(r).toMatchObject({ subtotal: 2834, discountTotal: 104, total: 2730 });
  });
  it("shares always add up to the order discount", () => {
    for (let seed = 1; seed < 200; seed++) {
      const lines = Array.from({ length: (seed % 7) + 1 }, (_, i) => ({ gross: ((seed * 7919 + i * 104729) % 50000) + 1 }));
      const r = priceOrder(lines, { kind: "percent", value: (seed * 37) % 10001 }, true);
      expect(r.lines.reduce((a, l) => a + l.orderDiscountShare, 0)).toBe(r.orderDiscount);
      expect(r.lines.every((l) => l.lineTotal >= 0)).toBe(true);
      expect(r.total).toBe(r.subtotal - r.discountTotal);
    }
  });
  it("rejects invalid discounts", () => {
    expect(() => discountAmount(5, { kind: "percent", value: 10001 })).toThrow();
    expect(() => discountAmount(5, { kind: "amount", value: 1.5 })).toThrow();
  });
});

describe("needsApproval", () => {
  it("allows exactly the limit", () => {
    expect(needsApproval(1000, 10000, 1000)).toBe(false);
    expect(needsApproval(1001, 10000, 1000)).toBe(true);
    expect(needsApproval(0, 0, 0)).toBe(false);
  });
});
