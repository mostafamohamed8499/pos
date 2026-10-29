import { describe, expect, it } from "vitest";
import { MAX_IMPORT_ROWS, type RawRow } from "@/features/import-export/columns";
import { toRows } from "@/features/import-export/parse";
import { findGroupMismatches, validateRows } from "@/features/import-export/validate";

const row = (n: number, cells: RawRow["cells"]): RawRow => ({ row: n, cells });
const keys = (r: { errors: Array<{ column: string | null; key: string }> }) => r.errors.map((e) => `${e.column}:${e.key}`);

describe("toRows (file → raw rows)", () => {
  it("maps headers case-insensitively, skips blank lines and reports missing/unknown columns", () => {
    const parsed = toRows([
      ["Name_AR", "sell_by", "Price", "colour"],
      ["كاجو", "unit", "10", "red"],
      ["", "", "", ""],
      ["  لوز  ", "weight", "", ""],
    ]);
    expect(parsed.missingColumns).toEqual([]);
    expect(parsed.unknownColumns).toEqual(["colour"]);
    expect(parsed.rows).toEqual([
      { row: 2, cells: { name_ar: "كاجو", sell_by: "unit", price: "10" } },
      { row: 4, cells: { name_ar: "لوز", sell_by: "weight" } },
    ]);
  });

  it("marks barcode/SKU cells that Excel stored as numbers", () => {
    const parsed = toRows([
      ["name_ar", "sell_by", "price", "barcode", "sku"],
      ["كاجو", "unit", 10, 12345678905, 42],
    ]);
    expect(parsed.rows[0]).toEqual({
      row: 2,
      cells: { name_ar: "كاجو", sell_by: "unit", price: "10", barcode: "12345678905", sku: "42" },
      numeric: ["barcode", "sku"],
    });
  });

  it("reports required columns that are missing", () => {
    expect(toRows([["name_en", "price"], ["x", "1"]]).missingColumns).toEqual(["name_ar", "sell_by"]);
  });
});

describe("validateRows", () => {
  it("converts a valid weight row to piasters and grams", () => {
    const { rows, fileErrors } = validateRows([
      row(2, { name_ar: "لوز", category: "مكسرات", sell_by: "وزن", price_per_kg: "480.5", cost: "380", low_stock: "2.5", stock: "25", sku: "ALM" }),
    ]);
    expect(fileErrors).toEqual([]);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].payload).toMatchObject({
      row: 2,
      name_ar: "لوز",
      sell_by: "weight",
      price: null,
      price_per_kg: 48050,
      cost: 38000,
      low_stock: 2500,
      stock: 25000,
      sku: "ALM",
      active: null,
    });
  });

  it("converts a valid unit row and accepts Arabic sell_by / active / digits", () => {
    const { rows } = validateRows([row(2, { name_ar: "مياه", sell_by: "قطعة", price: "٧", stock: "120", active: "لا" })]);
    expect(rows[0].payload).toMatchObject({ sell_by: "unit", price: 700, stock: 120, active: false });
  });

  it("requires the right price for sell_by", () => {
    const { rows } = validateRows([
      row(2, { name_ar: "a", sell_by: "unit", price_per_kg: "10" }),
      row(3, { name_ar: "b", sell_by: "weight", price: "10" }),
    ]);
    expect(keys(rows[0])).toEqual(["price:products.priceRequired"]);
    expect(keys(rows[1])).toEqual(["price_per_kg:products.pricePerKgRequired"]);
  });

  it("rejects bad values with the column that caused them", () => {
    const { rows } = validateRows([
      row(2, { sell_by: "box", price: "abc", active: "maybe" }),
      row(3, { name_ar: "x", sell_by: "unit", price: "1.234", cost: "-1", barcode: "6224000000017", low_stock: "1.5", stock: "2.5" }),
      row(4, { name_ar: "y", sell_by: "weight", price_per_kg: "10", stock: "1.2345" }),
    ]);
    // (barcode error: 13-digit numeric with a wrong check digit)
    expect(keys(rows[0])).toEqual(["name_ar:nameArRequired", "sell_by:sellByInvalid", "active:activeInvalid"]);
    expect(keys(rows[1])).toEqual([
      "price:products.priceInvalid",
      "cost:products.costInvalid",
      "barcode:products.barcodeCheckDigit",
      "low_stock:products.lowStockInvalid",
      "stock:stockInvalid",
    ]);
    expect(keys(rows[2])).toEqual(["stock:stockInvalid"]);
    expect(rows.every((r) => r.payload === null)).toBe(true);
  });

  it("flags duplicate SKUs and barcodes inside the file, pointing at the first row", () => {
    const { rows } = validateRows([
      row(2, { name_ar: "a", sell_by: "unit", price: "1", sku: "S1", barcode: "4006381333931" }),
      row(3, { name_ar: "b", sell_by: "unit", price: "1", sku: "S1" }),
      row(4, { name_ar: "c", sell_by: "unit", price: "1", barcode: "4006381333931" }),
    ]);
    expect(rows[0].errors).toEqual([]);
    expect(rows[1].errors).toEqual([{ column: "sku", key: "duplicateInFile", values: { row: "2" } }]);
    expect(rows[2].errors).toEqual([{ column: "barcode", key: "duplicateInFile", values: { row: "2" } }]);
    expect(rows[1].payload).toBeNull();
  });

  it("accepts negative stock (exports contain it); the server rejects it only for new variants", () => {
    const { rows } = validateRows([row(2, { name_ar: "a", sell_by: "weight", price_per_kg: "10", stock: "-0.5" })]);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].payload?.stock).toBe(-500);
  });

  it("rejects numeric barcode cells that may have lost leading zeros", () => {
    const numeric = (n: number, barcode: string) => ({ ...row(n, { name_ar: "a", sell_by: "unit", price: "1", barcode }), numeric: ["barcode" as const] });
    const { rows } = validateRows([numeric(2, "12345678905"), numeric(3, "4006381333931")]);
    expect(keys(rows[0])).toEqual(["barcode:barcodeAsNumber"]); // 11 digits: an EAN-13 that lost "00"
    expect(rows[1].errors).toEqual([]); // full valid EAN-13 is safe
  });

  it("requires new variant rows of one product to agree on the English name (normalized key)", () => {
    const { rows } = validateRows([
      row(2, { name_ar: "أرز", name_en: "Rice", category: "Grains", variant_ar: "1 كجم", sell_by: "unit", price: "50" }),
      row(3, { name_ar: "ارز", name_en: "Ruz", category: "grains", variant_ar: "5 كجم", sell_by: "unit", price: "240" }),
      row(4, { name_ar: "ارز", name_en: "Ruz", category: "Grains" }),
    ]);
    const mismatches = findGroupMismatches(rows.filter((r) => r.payload));
    expect([...mismatches.keys()]).toEqual([3]);
    expect(mismatches.get(3)).toEqual({ column: "name_en", key: "groupMismatch", values: { row: "2" } });
  });

  it("rejects empty files, missing columns and files over the row limit", () => {
    expect(validateRows([]).fileErrors).toEqual(["noRows"]);
    expect(validateRows([row(2, { name_ar: "a" })], ["sell_by"]).fileErrors).toEqual(["missingColumns"]);
    const many = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => row(i + 2, { name_ar: "a", sell_by: "unit", price: "1" }));
    expect(validateRows(many).fileErrors).toEqual(["tooManyRows"]);
  });

  it("validates 5,000 rows quickly", () => {
    const many = Array.from({ length: MAX_IMPORT_ROWS }, (_, i) =>
      row(i + 2, { name_ar: `صنف ${i}`, sell_by: i % 2 ? "unit" : "weight", price: "10", price_per_kg: "100", sku: `SKU-${i}` }),
    );
    const started = performance.now();
    const { rows } = validateRows(many);
    expect(performance.now() - started).toBeLessThan(500);
    expect(rows.filter((r) => r.errors.length > 0)).toEqual([]);
  });
});

describe("scale PLU (product form)", () => {
  it("normalises leading zeros and only allows weight items", async () => {
    const { parseVariant } = await import("@/features/catalog/variant-rules");
    expect(parseVariant({ sellBy: "weight", pricePerKg: "48", scalePlu: "00123" }).value?.scale_plu).toBe("123");
    expect(parseVariant({ sellBy: "weight", pricePerKg: "48", scalePlu: "0" }).errors.scalePlu).toBe("pluInvalid");
    expect(parseVariant({ sellBy: "weight", pricePerKg: "48", scalePlu: "1234567" }).errors.scalePlu).toBe("pluInvalid");
    expect(parseVariant({ sellBy: "unit", price: "10", scalePlu: "5" }).errors.scalePlu).toBe("pluWeightOnly");
    expect(parseVariant({ sellBy: "weight", pricePerKg: "48" }).value?.scale_plu).toBeNull();
  });
});

describe("scale PLU import column", () => {
  it("is part of the template, parser and export column list", async () => {
    const { PRODUCT_COLUMNS, COLUMN_HELP } = await import("@/features/import-export/columns");
    expect(PRODUCT_COLUMNS).toContain("scale_plu");
    expect(COLUMN_HELP.map(([c]) => c)).toContain("scale_plu");
  });

  it("validates PLUs: weight only, 1–6 digits, unique in the file as numbers", async () => {
    const { validateRows } = await import("@/features/import-export/validate");
    const { rows } = validateRows([
      { row: 2, cells: { name_ar: "لوز", sell_by: "weight", price_per_kg: "480", scale_plu: "0101" } },
      { row: 3, cells: { name_ar: "كاجو", sell_by: "weight", price_per_kg: "620", scale_plu: "101" } },
      { row: 4, cells: { name_ar: "مياه", sell_by: "unit", price: "7", scale_plu: "5" } },
      { row: 5, cells: { name_ar: "فستق", sell_by: "weight", price_per_kg: "950", scale_plu: "abc" } },
      { row: 6, cells: { name_ar: "كمون", sell_by: "weight", price_per_kg: "300" } },
    ]);
    expect(rows[0].payload?.scale_plu).toBe("101");
    expect(rows[1].errors).toContainEqual({ column: "scale_plu", key: "duplicateInFile", values: { row: "2" } });
    expect(rows[2].errors).toContainEqual({ column: "scale_plu", key: "products.pluWeightOnly" });
    expect(rows[3].errors).toContainEqual({ column: "scale_plu", key: "products.pluInvalid" });
    expect(rows[4].payload?.scale_plu).toBeNull();
  });
});
