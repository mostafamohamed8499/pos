import { getLocale, getTranslations } from "next-intl/server";
import { DownloadIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import { InventoryTable } from "@/features/inventory/components/inventory-table";
import { searchInventory } from "@/features/inventory/queries";
import { requireAppContext } from "@/lib/auth";

const PAGE_SIZE = 100;

// Out-of-stock first, then low; a ready-made purchase list.
export default async function LowStockPage({ searchParams }: PageProps<"/inventory/low-stock">) {
  const ctx = await requireAppContext();
  const params = await searchParams;
  const t = await getTranslations("inventory");
  const locale = await getLocale();
  if (!ctx.store) return <p className="text-muted-foreground">{t("noStore")}</p>;

  const page = pageFrom(params.page);
  const { items, total } = await searchInventory(
    ctx.store.id,
    { q: null, category: null, stock: "attention", limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
    locale,
  );

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t("lowStockTitle", { store: ctx.store.name })}</h1>
        {items.length > 0 && (
          <Button variant="outline" asChild>
            <a href="/inventory/export?format=xlsx&stock=attention">
              <DownloadIcon />
              {t("export")}
            </a>
          </Button>
        )}
      </div>
      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{t("lowStockEmpty")}</p>
      ) : (
        <InventoryTable items={items} storeId={ctx.store.id} storeName={ctx.store.name} canEdit={ctx.canEdit} showShortfall />
      )}
      <ListPagination page={page} pageSize={PAGE_SIZE} total={total} searchParams={params} pathname="/inventory/low-stock" />
    </div>
  );
}
