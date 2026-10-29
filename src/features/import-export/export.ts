import "server-only";
import Papa from "papaparse";
import writeXlsxFile, { type SheetData } from "write-excel-file/node";
import { createClient } from "@/lib/supabase/server";
import { quantityToInput, type SellBy } from "@/lib/quantity";
import { NO_STORE, productListParams } from "@/features/catalog/queries";
import { CSV_FORMULA, PRODUCT_COLUMNS } from "./columns";

type Cell = string | number | null;
const MAX_EXPORT = 20000;
const egp = (p: number | null) => (p === null ? null : p / 100);

export function fileResponse(
  rows: Cell[][],
  header: string[],
  format: "xlsx" | "csv",
  baseName: string,
  rightToLeft: boolean,
): Promise<Response> | Response {
  const date = new Date().toISOString().slice(0, 10);
  const fileName = `${baseName}-${date}.${format}`;
  const headers = { "Content-Disposition": `attachment; filename="${fileName}"`, "Cache-Control": "no-store" };

  if (format === "csv") {
    // BOM so Excel opens Arabic UTF-8 correctly. Cells that Excel would run as a formula
    // (= + @ tab CR, or "-" not followed by a digit) get a leading '. Negative numbers
    // such as stock "-3" stay plain so the file still re-imports.
    const cells = rows.map((r) => r.map((c) => (c === null ? "" : String(c))));
    const csv = "\uFEFF" + Papa.unparse([header, ...cells], { escapeFormulae: CSV_FORMULA });
    return new Response(csv, { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } });
  }
  const data: SheetData = [header.map((h) => ({ value: h, fontWeight: "bold" as const })), ...rows];
  return writeXlsxFile(data, {
    sheet: baseName,
    stickyRowsCount: 1,
    rightToLeft,
    columns: header.map(() => ({ width: 18 })),
  })
    .toBuffer()
    .then(
      (buffer) =>
        new Response(new Uint8Array(buffer), {
          headers: { ...headers, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
        }),
    );
}

/** Product rows in the import template's column order (one row per variant). */
export async function productExportRows(storeId: string | null, params: Record<string, string>) {
  const supabase = await createClient();
  const filters = productListParams(params);

  // Same filters as the list, via the same search function (RLS applies).
  const ids: string[] = [];
  for (let offset = 0; offset < MAX_EXPORT; offset += 200) {
    const { data, error } = await supabase.rpc("search_products", {
      p_store_id: storeId ?? NO_STORE,
      p_query: filters.q ?? undefined,
      p_category_id: filters.category ?? undefined,
      p_stock: filters.stock,
      p_status: filters.status,
      p_limit: 200,
      p_offset: offset,
    });
    if (error) throw error;
    ids.push(...data.map((p) => p.id));
    if (data.length < 200) break;
  }

  const rows: Cell[][] = [];
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    const { data: products, error } = await supabase
      .from("products")
      .select(
        "id, name_ar, name_en, is_active, categories(name_ar), product_variants(id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode, scale_plu, low_stock_threshold, is_active, sort_order)",
      )
      .in("id", chunk);
    if (error) throw error;

    const variantIds = products.flatMap((p) => p.product_variants.map((v) => v.id));
    const onHand = new Map<string, number>();
    if (storeId && variantIds.length) {
      const { data: lv, error: lvError } = await supabase
        .from("inventory_levels")
        .select("variant_id, on_hand")
        .eq("store_id", storeId)
        .in("variant_id", variantIds);
      if (lvError) throw lvError;
      for (const l of lv) onHand.set(l.variant_id, l.on_hand);
    }

    const byId = new Map(products.map((p) => [p.id, p]));
    for (const id of chunk) {
      const p = byId.get(id);
      if (!p) continue;
      for (const v of [...p.product_variants].sort((a, b) => a.sort_order - b.sort_order)) {
        const sellBy = v.sell_by as SellBy;
        const record: Record<(typeof PRODUCT_COLUMNS)[number], Cell> = {
          name_ar: p.name_ar,
          name_en: p.name_en,
          variant_ar: v.name_ar,
          variant_en: v.name_en,
          category: p.categories?.name_ar ?? null,
          sell_by: sellBy,
          price: egp(v.price),
          price_per_kg: egp(v.price_per_kg),
          cost: egp(v.cost),
          sku: v.sku,
          barcode: v.barcode,
          scale_plu: v.scale_plu,
          low_stock: v.low_stock_threshold === null ? null : Number(quantityToInput(v.low_stock_threshold, sellBy)),
          stock: storeId ? Number(quantityToInput(onHand.get(v.id) ?? 0, sellBy)) : null,
          // Per variant: import applies `active` to the variant only, so an archived
          // sibling never archives the whole product on re-import.
          active: v.is_active ? "yes" : "no",
        };
        rows.push(PRODUCT_COLUMNS.map((c) => record[c]));
      }
    }
  }
  return rows;
}

/** Inventory rows for one branch (stock-tracked, active variants). */
export async function inventoryExportRows(storeId: string, params: Record<string, string>) {
  const supabase = await createClient();
  const filters = productListParams(params);
  const rows: Cell[][] = [];
  for (let offset = 0; offset < MAX_EXPORT; offset += 500) {
    const { data, error } = await supabase.rpc("search_inventory", {
      p_store_id: storeId,
      p_query: filters.q ?? undefined,
      p_category_id: filters.category ?? undefined,
      p_stock: filters.stock,
      p_limit: 500,
      p_offset: offset,
    });
    if (error) throw error;
    for (const r of data) {
      const qty = (n: number | null) => (n === null ? null : Number(quantityToInput(n, r.sell_by)));
      rows.push([
        r.product_name_ar,
        r.variant_name_ar,
        r.category_name_ar,
        r.sku,
        r.barcode,
        r.sell_by,
        qty(r.on_hand),
        qty(r.low_stock_threshold),
        r.low_stock_threshold === null ? null : qty(Math.max(0, r.low_stock_threshold - r.on_hand)),
        r.stock_status,
      ]);
    }
    if (data.length < 500) break;
  }
  return rows;
}

export const INVENTORY_EXPORT_HEADER = [
  "name_ar",
  "variant_ar",
  "category",
  "sku",
  "barcode",
  "sell_by",
  "on_hand",
  "low_stock",
  "shortfall",
  "status",
];
