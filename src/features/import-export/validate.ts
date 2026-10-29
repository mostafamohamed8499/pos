import { parseVariant, type VariantErrors } from "@/features/catalog/variant-rules";
import { parseQuantity, type SellBy } from "@/lib/quantity";
import { normalizeSearch } from "@/lib/search-normalize";
import { MAX_IMPORT_ROWS, type ProductColumn, type RawRow } from "./columns";

// Pure validation shared by the browser (instant feedback) and the server (authoritative).
// Error values are translation keys under "import.errors" or "products.errors".

/** Payload the import_products() RPC expects (piasters, base units). */
export type ImportPayloadRow = {
  row: number;
  name_ar: string;
  name_en: string | null;
  variant_ar: string | null;
  variant_en: string | null;
  category: string | null;
  sell_by: SellBy;
  price: number | null;
  price_per_kg: number | null;
  cost: number | null;
  sku: string | null;
  barcode: string | null;
  /** Without leading zeros. null on an update row leaves the variant's PLU as it is. */
  scale_plu: string | null;
  low_stock: number | null;
  stock: number | null;
  active: boolean | null;
};

export type RowError = { column: ProductColumn | null; key: string; values?: Record<string, string> };

export type ValidatedRow = {
  row: number;
  cells: RawRow["cells"];
  payload: ImportPayloadRow | null;
  errors: RowError[];
};

export type ValidationResult = {
  rows: ValidatedRow[];
  fileErrors: string[];
};

const SELL_BY: Record<string, SellBy> = {
  unit: "unit",
  units: "unit",
  piece: "unit",
  pcs: "unit",
  قطعة: "unit",
  قطعه: "unit",
  بالقطعة: "unit",
  weight: "weight",
  kg: "weight",
  وزن: "weight",
  بالوزن: "weight",
};

const BOOL: Record<string, boolean> = {
  yes: true, y: true, true: true, "1": true, نعم: true, active: true, نشط: true,
  no: false, n: false, false: false, "0": false, لا: false, archived: false, مؤرشف: false,
};

const VARIANT_FIELD_TO_COLUMN: Record<keyof VariantErrors, ProductColumn> = {
  nameAr: "variant_ar",
  nameEn: "variant_en",
  price: "price",
  pricePerKg: "price_per_kg",
  cost: "cost",
  sku: "sku",
  barcode: "barcode",
  lowStock: "low_stock",
  scalePlu: "scale_plu",
};

export function validateRows(rows: RawRow[], missingColumns: ProductColumn[] = []): ValidationResult {
  const fileErrors: string[] = [];
  if (missingColumns.length > 0) fileErrors.push("missingColumns");
  if (rows.length === 0) fileErrors.push("noRows");
  if (rows.length > MAX_IMPORT_ROWS) fileErrors.push("tooManyRows");
  if (fileErrors.length > 0) return { rows: [], fileErrors };

  const validated = rows.map(validateRow);

  // Duplicates inside the file (SKU, barcode and PLU are unique per org). PLUs compare as
  // numbers ("0101" = "101"), so they use the parsed value.
  const pluFirst = new Map<string, number>();
  for (const r of validated) {
    const plu = r.payload?.scale_plu;
    if (!plu) continue;
    const seenAt = pluFirst.get(plu);
    if (seenAt === undefined) pluFirst.set(plu, r.row);
    else {
      r.errors.push({ column: "scale_plu", key: "duplicateInFile", values: { row: String(seenAt) } });
      r.payload = null;
    }
  }
  for (const column of ["sku", "barcode"] as const) {
    const first = new Map<string, number>();
    for (const r of validated) {
      const value = r.cells[column];
      if (!value) continue;
      const seenAt = first.get(value);
      if (seenAt === undefined) first.set(value, r.row);
      else {
        r.errors.push({ column, key: "duplicateInFile", values: { row: String(seenAt) } });
        r.payload = null;
      }
    }
  }

  return { rows: validated, fileErrors };
}

/**
 * New variant rows of one product (same name + category, with a variant name) must agree on
 * product-level fields. Uses the same normalized key as import_products() in the database.
 * Only rows that will create variants are checked; update rows keep their own product.
 */
export function findGroupMismatches(createRows: ValidatedRow[]): Map<number, RowError> {
  const groups = new Map<string, ValidatedRow>();
  const mismatches = new Map<number, RowError>();
  for (const r of createRows) {
    if (!r.payload?.variant_ar) continue;
    const key = `${normalizeSearch(r.payload.name_ar)}|${normalizeSearch(r.payload.category ?? "")}`;
    const head = groups.get(key);
    if (!head) groups.set(key, r);
    else if ((head.payload!.name_en ?? "") !== (r.payload.name_en ?? "")) {
      mismatches.set(r.row, { column: "name_en", key: "groupMismatch", values: { row: String(head.row) } });
    }
  }
  return mismatches;
}

function validateRow(raw: RawRow): ValidatedRow {
  const c = raw.cells;
  const errors: RowError[] = [];
  const text = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

  const nameAr = text(c.name_ar);
  if (!nameAr) errors.push({ column: "name_ar", key: "nameArRequired" });
  else if (nameAr.length > 200) errors.push({ column: "name_ar", key: "tooLong", values: { max: "200" } });

  const nameEn = text(c.name_en);
  if (nameEn && nameEn.length > 200) errors.push({ column: "name_en", key: "tooLong", values: { max: "200" } });

  const category = text(c.category);
  if (category && category.length > 100) errors.push({ column: "category", key: "tooLong", values: { max: "100" } });

  const sellBy = SELL_BY[(c.sell_by ?? "").trim().toLowerCase()];
  if (!c.sell_by) errors.push({ column: "sell_by", key: "sellByRequired" });
  else if (!sellBy) errors.push({ column: "sell_by", key: "sellByInvalid" });

  let active: boolean | null = null;
  if (c.active) {
    const b = BOOL[c.active.trim().toLowerCase()];
    if (b === undefined) errors.push({ column: "active", key: "activeInvalid" });
    else active = b;
  }

  if (!sellBy) return { row: raw.row, cells: c, payload: null, errors };

  const variant = parseVariant({
    nameAr: c.variant_ar,
    nameEn: c.variant_en,
    sellBy,
    price: c.price,
    pricePerKg: c.price_per_kg,
    cost: c.cost,
    sku: c.sku,
    barcode: c.barcode,
    lowStock: c.low_stock,
    scalePlu: c.scale_plu,
  });
  for (const [field, key] of Object.entries(variant.errors)) {
    errors.push({ column: VARIANT_FIELD_TO_COLUMN[field as keyof VariantErrors], key: `products.${key}` });
  }

  // A numeric Excel cell can't hold leading zeros; only accept it when it is a full,
  // check-digit-valid GTIN (validated above). Anything else must be re-entered as text.
  if (raw.numeric?.includes("barcode") && c.barcode && !variant.errors.barcode && ![8, 12, 13, 14].includes(c.barcode.length)) {
    errors.push({ column: "barcode", key: "barcodeAsNumber" });
  }

  // Negative stock is legal (exports contain it); it only matters for new variants (checked on the server).
  let stock: number | null = null;
  if (c.stock) {
    stock = parseQuantity(c.stock, sellBy, { allowNegative: true });
    if (stock === null) errors.push({ column: "stock", key: "stockInvalid" });
  }

  if (errors.length > 0 || !variant.value || !nameAr) return { row: raw.row, cells: c, payload: null, errors };

  const v = variant.value;
  return {
    row: raw.row,
    cells: c,
    errors,
    payload: {
      row: raw.row,
      name_ar: nameAr,
      name_en: nameEn,
      variant_ar: v.name_ar,
      variant_en: v.name_en,
      category,
      sell_by: sellBy,
      price: v.price,
      price_per_kg: v.price_per_kg,
      cost: v.cost,
      sku: v.sku,
      barcode: v.barcode,
      scale_plu: v.scale_plu,
      low_stock: v.low_stock_threshold,
      stock,
      active,
    },
  };
}
