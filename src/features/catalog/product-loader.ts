import "server-only";
import { createClient } from "@/lib/supabase/server";
import { quantityToInput } from "@/lib/quantity";
import type { ProductFormState } from "./form-state";

const egp = (piasters: number | null) => (piasters === null ? "" : (piasters / 100).toFixed(2).replace(/\.00$/, ""));

/** Loads a product into form state (strings as a person would type them). Null if not visible. */
export async function loadProductForm(id: string): Promise<ProductFormState | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("products")
    .select(
      "id, name_ar, name_en, category_id, image_path, is_active, updated_at, product_variants(id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode, scale_plu, low_stock_threshold, is_active, sort_order, created_at)",
    )
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const variants = [...data.product_variants].sort(
    (a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at),
  );
  return {
    id: data.id,
    isNew: false,
    version: data.updated_at,
    nameAr: data.name_ar,
    nameEn: data.name_en ?? "",
    categoryId: data.category_id,
    imagePath: data.image_path,
    isActive: data.is_active,
    variants: variants.map((v) => ({
      key: v.id,
      id: v.id,
      nameAr: v.name_ar ?? "",
      nameEn: v.name_en ?? "",
      sellBy: v.sell_by,
      price: egp(v.price),
      pricePerKg: egp(v.price_per_kg),
      cost: egp(v.cost),
      sku: v.sku ?? "",
      barcode: v.barcode ?? "",
      lowStock: v.low_stock_threshold === null ? "" : quantityToInput(v.low_stock_threshold, v.sell_by),
      scalePlu: v.scale_plu ?? "",
      isActive: v.is_active,
    })),
  };
}

/** Active categories for pickers, plus the product's current one even if archived. */
export async function loadCategoryOptions(locale: string, includeId?: string | null) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("categories")
    .select("id, name_ar, name_en, is_active")
    .order("sort_order");
  if (error) throw error;
  return data
    .filter((c) => c.is_active || c.id === includeId)
    .map((c) => ({ id: c.id, label: locale === "en" && c.name_en ? c.name_en : c.name_ar }));
}
