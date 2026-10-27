import { CategoriesManager } from "@/features/catalog/components/categories-manager";
import { requireAppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export default async function CategoriesPage() {
  const ctx = await requireAppContext();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("categories")
    .select("id, name_ar, name_en, is_active, sort_order, products(count)")
    .eq("org_id", ctx.org.id)
    .order("sort_order")
    .order("created_at");
  if (error) throw error;

  const categories = data.map((c) => ({
    id: c.id,
    name_ar: c.name_ar,
    name_en: c.name_en,
    is_active: c.is_active,
    productCount: c.products[0]?.count ?? 0,
  }));

  return <CategoriesManager categories={categories} canEdit={ctx.canEdit} />;
}
