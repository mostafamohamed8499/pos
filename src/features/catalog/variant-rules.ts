import { barcodeProblem } from "@/lib/barcode";
import { parseEgp } from "@/lib/money";
import { parseQuantity, type SellBy } from "@/lib/quantity";

// Shared by the product form and the Excel/CSV import so both enforce the same rules.
// Inputs are what a person typed (EGP, kg); output is DB units (piasters, grams).
// Error values are translation keys under "products.errors".

export type VariantText = {
  nameAr?: string | null;
  nameEn?: string | null;
  sellBy: SellBy;
  price?: string | null;
  pricePerKg?: string | null;
  cost?: string | null;
  sku?: string | null;
  barcode?: string | null;
  lowStock?: string | null;
};

export type ParsedVariant = {
  name_ar: string | null;
  name_en: string | null;
  sell_by: SellBy;
  price: number | null;
  price_per_kg: number | null;
  cost: number | null;
  sku: string | null;
  barcode: string | null;
  low_stock_threshold: number | null;
};

export type VariantErrors = Partial<Record<"nameAr" | "nameEn" | "price" | "pricePerKg" | "cost" | "sku" | "barcode" | "lowStock", string>>;

const blank = (v: string | null | undefined) => (v ?? "").trim() === "";
const clean = (v: string | null | undefined) => (blank(v) ? null : v!.trim());

export function parseVariant(input: VariantText): { value: ParsedVariant | null; errors: VariantErrors } {
  const errors: VariantErrors = {};
  const nameAr = clean(input.nameAr);
  const nameEn = clean(input.nameEn);
  if (nameAr && nameAr.length > 100) errors.nameAr = "variantName";
  if (nameEn && nameEn.length > 100) errors.nameEn = "variantName";

  let price: number | null = null;
  let pricePerKg: number | null = null;
  if (input.sellBy === "unit") {
    if (blank(input.price)) errors.price = "priceRequired";
    else if ((price = parseEgp(input.price!)) === null) errors.price = "priceInvalid";
  } else {
    if (blank(input.pricePerKg)) errors.pricePerKg = "pricePerKgRequired";
    else if ((pricePerKg = parseEgp(input.pricePerKg!)) === null) errors.pricePerKg = "priceInvalid";
  }

  let cost: number | null = null;
  if (!blank(input.cost) && (cost = parseEgp(input.cost!)) === null) errors.cost = "costInvalid";

  const sku = clean(input.sku);
  if (sku && sku.length > 64) errors.sku = "skuInvalid";

  const barcode = clean(input.barcode);
  const problem = barcode ? barcodeProblem(barcode) : null;
  if (problem === "format") errors.barcode = "barcodeFormat";
  if (problem === "checkDigit") errors.barcode = "barcodeCheckDigit";

  let lowStock: number | null = null;
  if (!blank(input.lowStock) && (lowStock = parseQuantity(input.lowStock!, input.sellBy)) === null) {
    errors.lowStock = "lowStockInvalid";
  }

  if (Object.keys(errors).length > 0) return { value: null, errors };
  return {
    value: {
      name_ar: nameAr,
      name_en: nameEn,
      sell_by: input.sellBy,
      price,
      price_per_kg: pricePerKg,
      cost,
      sku,
      barcode,
      low_stock_threshold: lowStock,
    },
    errors,
  };
}
