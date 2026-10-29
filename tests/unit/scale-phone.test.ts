import { describe, expect, it } from "vitest";
import { normalizePhone } from "@/lib/phone";
import { DEFAULT_SCALE_FORMAT, isValidScaleFormat, parseScaleBarcode } from "@/lib/scale-barcode";

// Same labels as supabase/tests/09_sales.test.sql (private.parse_scale_barcode).
describe("parseScaleBarcode", () => {
  it("reads a weight label", () => {
    expect(parseScaleBarcode("2100123007509", DEFAULT_SCALE_FORMAT)).toEqual({ plu: 123, grams: 750, price: null });
  });
  it("reads a price label with a 1-digit prefix and 6-digit PLU", () => {
    expect(parseScaleBarcode("2000123050003", { prefixes: ["2"], plu_length: 6, value: "price" })).toEqual({
      plu: 123, grams: null, price: 5000,
    });
  });
  it("rejects bad check digits, other prefixes and lengths", () => {
    expect(parseScaleBarcode("2100123007500", DEFAULT_SCALE_FORMAT)).toBeNull();
    expect(parseScaleBarcode("2100123007509", { ...DEFAULT_SCALE_FORMAT, prefixes: ["20"] })).toBeNull();
    expect(parseScaleBarcode("12345670", DEFAULT_SCALE_FORMAT)).toBeNull();
  });
  it("prefers the longest prefix", () => {
    expect(parseScaleBarcode("2100123007509", { prefixes: ["2", "21"], plu_length: 5, value: "weight" })?.plu).toBe(123);
  });
});

describe("isValidScaleFormat", () => {
  it("accepts the default and 2+6+5", () => {
    expect(isValidScaleFormat(DEFAULT_SCALE_FORMAT)).toBe(true);
    expect(isValidScaleFormat({ prefixes: ["2"], plu_length: 6, value: "price" })).toBe(true);
  });
  it("refuses 29, too many value digits, unknown kinds and missing fields", () => {
    expect(isValidScaleFormat({ prefixes: ["29"], plu_length: 5, value: "weight" })).toBe(false);
    expect(isValidScaleFormat({ prefixes: ["2"], plu_length: 4, value: "weight" })).toBe(false);
    expect(isValidScaleFormat({ prefixes: ["20"], plu_length: 5, value: "kg" })).toBe(false);
    expect(isValidScaleFormat({ plu_length: 5, value: "weight" })).toBe(false);
  });
});

describe("normalizePhone", () => {
  it("normalises Egyptian mobiles to 01XXXXXXXXX", () => {
    expect(normalizePhone("01012345678")).toBe("01012345678");
    expect(normalizePhone("+20 101 234 5678")).toBe("01012345678");
    expect(normalizePhone("00201012345678")).toBe("01012345678");
    expect(normalizePhone("٠١٠١٢٣٤٥٦٧٨")).toBe("01012345678");
  });
  it("keeps other numbers and rejects junk", () => {
    expect(normalizePhone("0225250000")).toBe("0225250000");
    expect(normalizePhone("abc")).toBeNull();
    expect(normalizePhone("123")).toBeNull();
  });
});
