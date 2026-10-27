import "server-only";
import { createClient } from "@/lib/supabase/server";
import type { InventoryItem } from "./types";

type Filters = { q: string | null; category: string | null; stock: string; limit: number; offset: number };

export async function searchInventory(storeId: string, filters: Filters, locale: string) {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("search_inventory", {
    p_store_id: storeId,
    p_query: filters.q ?? undefined,
    p_category_id: filters.category ?? undefined,
    p_stock: filters.stock,
    p_limit: filters.limit,
    p_offset: filters.offset,
  });
  if (error) throw error;
  const pick = (ar: string | null, en: string | null) => (locale === "en" && en ? en : ar);
  const items: InventoryItem[] = data.map((r) => ({
    variantId: r.variant_id,
    productId: r.product_id,
    name: pick(r.product_name_ar, r.product_name_en) ?? "",
    variantName: pick(r.variant_name_ar, r.variant_name_en),
    sku: r.sku,
    barcode: r.barcode,
    sellBy: r.sell_by,
    onHand: r.on_hand,
    threshold: r.low_stock_threshold,
    status: r.stock_status as InventoryItem["status"],
  }));
  return { items, total: data[0]?.total_count ?? 0 };
}

/** One variant's row for the ?history= deep link (null if not visible or not stock-tracked). */
export async function inventoryItem(storeId: string, variantId: string, locale: string) {
  const supabase = await createClient();
  const { data } = await supabase.from("product_variants").select("barcode, sku").eq("id", variantId).maybeSingle();
  const code = data?.barcode ?? data?.sku;
  if (!code) return null;
  const { items } = await searchInventory(storeId, { q: code, category: null, stock: "all", limit: 5, offset: 0 }, locale);
  return items.find((i) => i.variantId === variantId) ?? null;
}
