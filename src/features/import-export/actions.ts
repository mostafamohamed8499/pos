"use server";

import { revalidatePath } from "next/cache";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { normalizeSearch } from "@/lib/search-normalize";
import { MAX_IMPORT_ROWS, PRODUCT_COLUMNS, type ProductColumn, type RawRow } from "./columns";
import { findGroupMismatches, validateRows, type ImportPayloadRow, type RowError } from "./validate";

export type PreviewRow = { row: number; status: "create" | "update" | "error"; errors: RowError[] };

export type ImportPreview = {
  fileErrors: string[];
  rows: PreviewRow[];
  summary: { create: number; update: number; errors: number; newCategories: string[]; stockIgnored: number };
};

/** Never trust the browser: rebuild raw rows from plain strings only. */
function sanitize(rows: RawRow[]): RawRow[] {
  const allowed = new Set<string>(PRODUCT_COLUMNS);
  return rows.slice(0, MAX_IMPORT_ROWS + 1).map((r) => {
    const cells: RawRow["cells"] = {};
    for (const [k, v] of Object.entries(r.cells ?? {})) {
      if (allowed.has(k) && typeof v === "string") cells[k as ProductColumn] = v.slice(0, 500);
    }
    const numeric = (r.numeric ?? []).filter((c): c is "barcode" | "sku" => c === "barcode" || c === "sku");
    return { row: Number.isInteger(r.row) ? r.row : 0, cells, ...(numeric.length ? { numeric } : {}) };
  });
}

async function analyse(orgId: string, rawRows: RawRow[], missingColumns: ProductColumn[]) {
  const { rows, fileErrors } = validateRows(sanitize(rawRows), missingColumns);
  const empty = {
    fileErrors,
    rows: [] as PreviewRow[],
    payloads: [] as ImportPayloadRow[],
    newCategories: [] as string[],
    stockIgnored: 0,
  };
  if (fileErrors.length > 0) return empty;

  const supabase = await createClient();
  const valid = rows.filter((r) => r.payload);
  const skus = valid.map((r) => r.payload!.sku).filter((v): v is string => !!v);
  const barcodes = valid.map((r) => r.payload!.barcode).filter((v): v is string => !!v);
  const plus = valid.map((r) => r.payload!.scale_plu).filter((v): v is string => !!v);

  const [{ data: conflicts, error }, { data: categories, error: catError }, { data: pluHits, error: pluError }] =
    await Promise.all([
      supabase.rpc("catalog_conflicts", { p_org_id: orgId, p_skus: skus, p_barcodes: barcodes }),
      supabase.from("categories").select("name_ar, name_en").eq("org_id", orgId),
      plus.length
        ? supabase
            .from("product_variants")
            .select("id, scale_plu, product:products!inner(name_ar)")
            .eq("org_id", orgId)
            .in("scale_plu", plus)
        : Promise.resolve({ data: [], error: null }),
    ]);
  if (error) throw error;
  if (catError) throw catError;
  if (pluError) throw pluError;
  const pluOwner = new Map(pluHits.map((h) => [h.scale_plu, h]));

  const skuOwner = new Map(conflicts.filter((c) => c.kind === "sku").map((c) => [c.value, c]));
  const barcodeOwner = new Map(conflicts.filter((c) => c.kind === "barcode").map((c) => [c.value, c]));
  const knownCategories = new Set(
    categories.flatMap((c) => [c.name_ar, c.name_en]).filter((n): n is string => !!n).map(normalizeSearch),
  );
  const newCategories = new Map<string, string>();
  let stockIgnored = 0;

  const preview: PreviewRow[] = rows.map((r) => {
    if (!r.payload) return { row: r.row, status: "error", errors: r.errors };
    const p = r.payload;
    // Same matching as import_products(): SKU first, else barcode.
    const updating = p.sku ? skuOwner.get(p.sku) : p.barcode ? barcodeOwner.get(p.barcode) : undefined;
    const errors: RowError[] = [];
    const barcodeHit = p.barcode ? barcodeOwner.get(p.barcode) : undefined;
    if (barcodeHit && barcodeHit.variant_id !== updating?.variant_id) {
      errors.push({ column: "barcode", key: "products.barcodeTaken", values: { name: barcodeHit.product_name_ar } });
    }
    const pluHit = p.scale_plu ? pluOwner.get(p.scale_plu) : undefined;
    if (pluHit && pluHit.id !== updating?.variant_id) {
      errors.push({ column: "scale_plu", key: "products.pluTaken", values: { name: pluHit.product.name_ar } });
    }
    // Same rule as the database: unit <-> weight is fixed once a variant has stock history.
    if (updating && updating.has_movements && updating.sell_by !== p.sell_by) {
      errors.push({ column: "sell_by", key: "products.sellByLocked" });
    }
    if (!updating && p.stock !== null && p.stock < 0) errors.push({ column: "stock", key: "stockNegative" });
    if (updating && p.stock) stockIgnored++;
    if (p.category && !knownCategories.has(normalizeSearch(p.category))) {
      newCategories.set(normalizeSearch(p.category), p.category);
    }
    if (errors.length > 0) return { row: r.row, status: "error", errors };
    return { row: r.row, status: updating ? "update" : "create", errors: [] };
  });

  // Product-level consistency between new variant rows of the same product.
  const createRows = rows.filter((r) => preview.find((p) => p.row === r.row)?.status === "create");
  for (const [row, error] of findGroupMismatches(createRows)) {
    const target = preview.find((p) => p.row === row)!;
    target.status = "error";
    target.errors.push(error);
  }

  return {
    fileErrors,
    rows: preview,
    payloads: valid.map((r) => r.payload!),
    newCategories: [...newCategories.values()],
    stockIgnored,
  };
}

export async function previewImport(
  rawRows: RawRow[],
  missingColumns: ProductColumn[],
): Promise<ActionResult<ImportPreview>> {
  const ctx = await requireEditor();
  try {
    const a = await analyse(ctx.org.id, rawRows, missingColumns);
    return ok({
      fileErrors: a.fileErrors,
      rows: a.rows,
      summary: {
        create: a.rows.filter((r) => r.status === "create").length,
        update: a.rows.filter((r) => r.status === "update").length,
        errors: a.rows.filter((r) => r.status === "error").length,
        newCategories: a.newCategories,
        stockIgnored: a.stockIgnored,
      },
    });
  } catch (e) {
    return fail(e as { code?: string });
  }
}

export type ImportResult = {
  created_products: number;
  created_variants: number;
  updated_variants: number;
  created_categories: number;
  stock_movements: number;
};

/** All-or-nothing: refuses if any row has an error; the RPC runs in one transaction. */
export async function commitImport(
  rawRows: RawRow[],
  missingColumns: ProductColumn[],
): Promise<ActionResult<ImportResult>> {
  const ctx = await requireEditor();
  if (!ctx.store) return { ok: false, error: "noStore" };
  try {
    const a = await analyse(ctx.org.id, rawRows, missingColumns);
    if (a.fileErrors.length > 0 || a.rows.some((r) => r.status === "error")) {
      return { ok: false, error: "hasErrors" };
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("import_products", { p_store_id: ctx.store.id, p_rows: a.payloads });
    if (error) {
      if (error.code === "23505" || error.hint === "sell_by_locked") return { ok: false, error: "conflict" };
      return fail(error);
    }
    revalidatePath("/products");
    revalidatePath("/categories");
    revalidatePath("/inventory");
    return ok(data as ImportResult);
  } catch (e) {
    return fail(e as { code?: string });
  }
}
