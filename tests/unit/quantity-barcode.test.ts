import { describe, expect, it } from "vitest";
import { barcodeProblem, ean13CheckDigit, isValidEan13, isValidGtin } from "@/lib/barcode";
import { parseEgp } from "@/lib/money";
import { formatQuantity, parseQuantity, quantityToInput } from "@/lib/quantity";

describe("parseQuantity", () => {
  it("parses whole pieces for unit items", () => {
    expect(parseQuantity("12", "unit")).toBe(12);
    expect(parseQuantity("١٢", "unit")).toBe(12);
    expect(parseQuantity("1.5", "unit")).toBeNull();
  });

  it("parses kilograms into grams for weight items", () => {
    expect(parseQuantity("2", "weight")).toBe(2000);
    expect(parseQuantity("2.5", "weight")).toBe(2500);
    expect(parseQuantity("0.125", "weight")).toBe(125);
    expect(parseQuantity("٢٫٧٥", "weight")).toBe(2750);
    expect(parseQuantity("1.2345", "weight")).toBeNull();
  });

  it("rejects negatives unless allowed", () => {
    expect(parseQuantity("-3", "unit")).toBeNull();
    expect(parseQuantity("-3", "unit", { allowNegative: true })).toBe(-3);
    expect(parseQuantity("-0.5", "weight", { allowNegative: true })).toBe(-500);
  });

  it("treats a comma before three digits as ambiguous, otherwise as a decimal", () => {
    expect(parseQuantity("1,500", "weight")).toBeNull();
    expect(parseQuantity("1,5", "weight")).toBe(1500);
    expect(parseEgp("12,50")).toBe(1250);
    expect(parseEgp("1,250")).toBeNull();
  });

  it("accepts a leading decimal point", () => {
    expect(parseQuantity(".5", "weight")).toBe(500);
    expect(parseEgp(".75")).toBe(75);
  });

  it("rejects junk", () => {
    expect(parseQuantity("", "unit")).toBeNull();
    expect(parseQuantity("abc", "weight")).toBeNull();
    expect(parseQuantity("1,000", "unit")).toBeNull();
  });
});

describe("quantityToInput / formatQuantity", () => {
  it("round-trips through parseQuantity", () => {
    for (const grams of [0, 125, 1000, 2500, 18000, 1]) {
      expect(parseQuantity(quantityToInput(grams, "weight"), "weight")).toBe(grams);
    }
    expect(quantityToInput(2500, "weight")).toBe("2.5");
    expect(quantityToInput(-750, "weight")).toBe("-0.75");
    expect(quantityToInput(7, "unit")).toBe("7");
  });

  it("formats for display", () => {
    expect(formatQuantity(1250, "weight", "en")).toBe("1.25 kg");
    expect(formatQuantity(40, "unit", "ar")).toBe("40");
  });
});

describe("EAN-13", () => {
  it("computes check digits", () => {
    expect(ean13CheckDigit("400638133393")).toBe(1);
    expect(ean13CheckDigit("290000000007")).toBe(0);
  });

  it("validates codes", () => {
    expect(isValidEan13("4006381333931")).toBe(true);
    expect(isValidEan13("4006381333932")).toBe(false);
    expect(isValidEan13("400638133393")).toBe(false);
  });

  it("validates every GTIN length", () => {
    expect(isValidGtin("96385074")).toBe(true); // EAN-8
    expect(isValidGtin("036000291452")).toBe(true); // UPC-A
    expect(isValidGtin("4006381333931")).toBe(true); // EAN-13
    expect(isValidGtin("10036000291459")).toBe(true); // GTIN-14
    expect(isValidGtin("036000291453")).toBe(false);
  });

  it("explains user barcode problems", () => {
    expect(barcodeProblem("4006381333931")).toBeNull();
    expect(barcodeProblem("4006381333932")).toBe("checkDigit");
    expect(barcodeProblem("ABC-123")).toBeNull();
    expect(barcodeProblem("12")).toBe("format");
    expect(barcodeProblem("has space")).toBe("format");
    expect(barcodeProblem("036000291453")).toBe("checkDigit"); // UPC-A typo
    expect(barcodeProblem("123456789012345678")).toBe("format"); // > 14 digits: Excel precision loss
    expect(barcodeProblem("12345")).toBeNull(); // short internal code
  });
});
