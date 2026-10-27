import { describe, expect, it } from "vitest";
import { formatEgp, parseEgp, roundHalfUp } from "@/lib/money";
import { formatWeight, weightLineTotal } from "@/lib/weight";

describe("roundHalfUp", () => {
  it("rounds halves away from zero", () => {
    expect(roundHalfUp(2.5)).toBe(3);
    expect(roundHalfUp(2.4999)).toBe(2);
    expect(roundHalfUp(-2.5)).toBe(-3);
  });
});

describe("parseEgp", () => {
  it("parses whole and fractional EGP into piasters", () => {
    expect(parseEgp("12")).toBe(1200);
    expect(parseEgp("12.5")).toBe(1250);
    expect(parseEgp("12.05")).toBe(1205);
    expect(parseEgp(" 0.99 ")).toBe(99);
  });

  it("accepts Arabic-Indic digits and the Arabic decimal separator", () => {
    expect(parseEgp("١٢٫٥")).toBe(1250);
  });

  it("rejects invalid input", () => {
    expect(parseEgp("")).toBeNull();
    expect(parseEgp("12.345")).toBeNull();
    expect(parseEgp("-1")).toBeNull();
    expect(parseEgp("abc")).toBeNull();
  });
});

describe("formatEgp", () => {
  it("formats piasters in English", () => {
    expect(formatEgp(1250, "en")).toMatch(/12\.50/);
  });

  it("formats piasters in Arabic with Western digits", () => {
    expect(formatEgp(1250, "ar")).toContain("12.50");
    expect(formatEgp(1250, "ar")).not.toMatch(/[\u0660-\u0669]/);
  });

  it("refuses non-integer piasters", () => {
    expect(() => formatEgp(12.5, "en")).toThrow(RangeError);
  });
});

describe("weightLineTotal", () => {
  it("prices grams against a per-kg price", () => {
    // 250 g of almonds at 480.00 EGP/kg = 120.00 EGP
    expect(weightLineTotal(250, 48000)).toBe(12000);
    expect(weightLineTotal(1000, 48000)).toBe(48000);
  });

  it("rounds half-up to the nearest piaster", () => {
    // 333 g × 100.00 EGP/kg = 3330 piasters exactly
    expect(weightLineTotal(333, 10000)).toBe(3330);
    // 125 g × 0.04 EGP/kg = 0.5 piaster → 1
    expect(weightLineTotal(125, 4)).toBe(1);
    // 123 g × 0.03 EGP/kg = 0.369 → 0
    expect(weightLineTotal(123, 3)).toBe(0);
  });

  it("rejects invalid quantities", () => {
    expect(() => weightLineTotal(0, 100)).toThrow(RangeError);
    expect(() => weightLineTotal(1.5, 100)).toThrow(RangeError);
    expect(() => weightLineTotal(100, -1)).toThrow(RangeError);
  });
});

describe("formatWeight", () => {
  it("shows grams under a kilogram and kilograms above", () => {
    expect(formatWeight(750, "en")).toBe("750 g");
    expect(formatWeight(1250, "en")).toBe("1.25 kg");
    expect(formatWeight(500, "ar")).toBe("500 جم");
    expect(formatWeight(1250, "ar")).toBe("1.25 كجم");
  });
});
