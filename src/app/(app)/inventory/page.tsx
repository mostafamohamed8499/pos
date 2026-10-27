import { getLocale, getTranslations } from "next-intl/server";
import { DownloadIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FilterSelect } from "@/components/data/filter-select";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import { SearchInput } from "@/components/data/search-input";
import { productListParams } from "@/features/catalog/queries";
import { InventoryTable } from "@/features/inventory/components/inventory-table";
import { inventoryItem, searchInventory } from "@/features/inventory/queries";
import { requireAppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

const PAGE_SIZE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function InventoryPage({ searchParams }: PageProps<"/inventory">) {
  const ctx = await requireAppContext();
  const params = await searchParams;
  const t = await getTranslations("inventory");
  const tProducts = await getTranslations("products");
  const locale = await getLocale();
  if (!ctx.store) return <p className="text-muted-foreground">{t("noStore")}</p>;

  const filters = productListParams(params);
  const page = pageFrom(params.page);
  const supabase = await createClient();
  const historyId = typeof params.history === "string" && UUID.test(params.history) ? params.history : null;

  const [{ items, total }, categoriesRes, historyItem] = await Promise.all([
    searchInventory(
      ctx.store.id,
      { q: filters.q, category: filters.category, stock: filters.stock, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
      locale,
    ),
    supabase.from("categories").select("id, name_ar, name_en").eq("is_active", true).order("sort_order"),
    historyId ? inventoryItem(ctx.store.id, historyId, locale) : null,
  ]);
  if (categoriesRes.error) throw categoriesRes.error;

  const exportQuery = new URLSearchParams(
    Object.entries({ q: filters.q, category: filters.category, stock: filters.stock }).filter(
      (e): e is [string, string] => !!e[1] && e[1] !== "all",
    ),
  ).toString();

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t("title", { store: ctx.store.name })}</h1>
        <Button variant="outline" asChild>
          <a href={`/inventory/export?format=xlsx${exportQuery ? `&${exportQuery}` : ""}`}>
            <DownloadIcon />
            {t("export")}
          </a>
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <SearchInput placeholder={tProducts("searchPlaceholder")} />
        <FilterSelect
          param="category"
          label={tProducts("category")}
          options={[
            { value: null, label: tProducts("allCategories") },
            ...categoriesRes.data.map((c) => ({ value: c.id, label: locale === "en" && c.name_en ? c.name_en : c.name_ar })),
          ]}
        />
        <FilterSelect
          param="stock"
          label={tProducts("stockFilter")}
          options={[
            { value: null, label: tProducts("stockAll") },
            { value: "ok", label: tProducts("stockOk") },
            { value: "low", label: tProducts("stockLow") },
            { value: "out", label: tProducts("stockOut") },
            { value: "attention", label: tProducts("stockAttention") },
          ]}
        />
      </div>
      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <InventoryTable
          // Remount when the deep-linked item changes so its sheet opens.
          key={historyItem?.variantId ?? "list"}
          items={items}
          storeId={ctx.store.id}
          storeName={ctx.store.name}
          canEdit={ctx.canEdit}
          historyItem={historyItem}
        />
      )}
      <ListPagination page={page} pageSize={PAGE_SIZE} total={total} searchParams={params} pathname="/inventory" />
    </div>
  );
}
