import Link from "next/link";
import Image from "next/image";
import { getLocale, getTranslations } from "next-intl/server";
import { DownloadIcon, ImageIcon, PlusIcon, UploadIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FilterSelect } from "@/components/data/filter-select";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import { SearchInput } from "@/components/data/search-input";
import { StockBadge, type StockStatus } from "@/components/data/stock-badge";
import { productImageUrl } from "@/features/catalog/images";
import { NO_STORE, productListParams, type ProductVariantSummary } from "@/features/catalog/queries";
import type { Locale } from "@/i18n/config";
import { requireAppContext } from "@/lib/auth";
import { formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatQuantity } from "@/lib/quantity";
import { createClient } from "@/lib/supabase/server";

const PAGE_SIZE = 50;

export default async function ProductsPage({ searchParams }: PageProps<"/products">) {
  const ctx = await requireAppContext();
  const params = await searchParams;
  const filters = productListParams(params);
  const page = pageFrom(params.page);
  const t = await getTranslations("products");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();

  const [productsRes, categoriesRes] = await Promise.all([
    supabase.rpc("search_products", {
      p_store_id: ctx.store?.id ?? NO_STORE,
      p_query: filters.q ?? undefined,
      p_category_id: filters.category ?? undefined,
      p_stock: filters.stock,
      p_status: filters.status,
      p_limit: PAGE_SIZE,
      p_offset: (page - 1) * PAGE_SIZE,
    }),
    supabase.from("categories").select("id, name_ar, name_en").eq("is_active", true).order("sort_order"),
  ]);
  if (productsRes.error) throw productsRes.error;
  if (categoriesRes.error) throw categoriesRes.error;

  const rows = productsRes.data;
  const total = rows[0]?.total_count ?? 0;
  const name = (ar: string | null, en: string | null) => (locale === "en" && en ? en : ar ?? "");
  const exportQuery = new URLSearchParams(
    Object.entries({ q: filters.q, category: filters.category, stock: filters.stock, status: filters.status }).filter(
      (e): e is [string, string] => !!e[1],
    ),
  ).toString();

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <div className="flex flex-wrap gap-2">
          {ctx.canEdit && (
            <Button variant="outline" asChild>
              <Link href="/products/import">
                <UploadIcon />
                {t("import")}
              </Link>
            </Button>
          )}
          {ctx.canEdit && (
            <Button variant="outline" asChild>
              <a href={`/products/export?format=xlsx${exportQuery ? `&${exportQuery}` : ""}`}>
                <DownloadIcon />
                {t("export")}
              </a>
            </Button>
          )}
          {ctx.canEdit && (
            <Button asChild>
              <Link href="/products/new">
                <PlusIcon />
                {t("new")}
              </Link>
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <SearchInput placeholder={t("searchPlaceholder")} />
        <FilterSelect
          param="category"
          label={t("category")}
          options={[
            { value: null, label: t("allCategories") },
            ...categoriesRes.data.map((c) => ({ value: c.id, label: name(c.name_ar, c.name_en) })),
          ]}
        />
        <FilterSelect
          param="stock"
          label={t("stockFilter")}
          options={[
            { value: null, label: t("stockAll") },
            { value: "ok", label: t("stockOk") },
            { value: "low", label: t("stockLow") },
            { value: "out", label: t("stockOut") },
            { value: "attention", label: t("stockAttention") },
          ]}
        />
        <FilterSelect
          param="status"
          label={t("statusFilter")}
          defaultValue="active"
          options={[
            { value: "active", label: t("statusActive") },
            { value: "archived", label: t("statusArchived") },
            { value: "all", label: t("statusAll") },
          ]}
        />
      </div>

      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          {filters.isFiltered ? t("empty") : t("emptyCatalog")}
        </p>
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-12 max-md:hidden" />
                <TableHead>{t("colProduct")}</TableHead>
                <TableHead className="max-lg:hidden">{t("colCategory")}</TableHead>
                <TableHead>{t("colPrice")}</TableHead>
                <TableHead className="max-sm:hidden">{t("colStock")}</TableHead>
                <TableHead>{t("colStatus")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((p) => {
                const variants = (p.variants as ProductVariantSummary[]).filter((v) => v.is_active || !p.is_active);
                const image = productImageUrl(p.image_path);
                return (
                  <TableRow key={p.id} className="relative">
                    <TableCell className="max-md:hidden">
                      <div className="flex size-10 items-center justify-center overflow-hidden rounded-md bg-muted">
                        {image ? (
                          <Image src={image} alt="" width={40} height={40} unoptimized className="size-10 object-cover" />
                        ) : (
                          <ImageIcon className="size-4 text-muted-foreground" />
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-64">
                      {/* Stretched link: the whole row opens the product */}
                      <Link href={`/products/${p.id}`} className="font-medium after:absolute after:inset-0">
                        {name(p.name_ar, p.name_en)}
                      </Link>
                      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                        {variants.length > 1 && <span>{t("variantsCount", { countText: formatNumber(variants.length, locale) })}</span>}
                        {variants.length === 1 && variants[0].sku && <span dir="ltr">{variants[0].sku}</span>}
                        {!p.is_active && <Badge variant="outline">{t("archivedBadge")}</Badge>}
                      </div>
                    </TableCell>
                    <TableCell className="text-muted-foreground max-lg:hidden">
                      {p.category_id ? name(p.category_name_ar, p.category_name_en) : "—"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{priceLabel(variants, locale, t("perKg"))}</TableCell>
                    <TableCell className="whitespace-nowrap max-sm:hidden">{stockLabel(variants, locale)}</TableCell>
                    <TableCell>
                      <StockBadge status={p.stock_status as StockStatus} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <ListPagination page={page} pageSize={PAGE_SIZE} total={total} searchParams={params} pathname="/products" />
    </div>
  );
}

function priceLabel(variants: ProductVariantSummary[], locale: Locale, perKg: string): string {
  const prices = variants.map((v) => (v.sell_by === "weight" ? v.price_per_kg : v.price)).filter((p): p is number => p !== null);
  if (prices.length === 0) return "—";
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const suffix = variants.every((v) => v.sell_by === "weight") ? ` ${perKg}` : "";
  if (min === max) return `${formatEgp(min, locale)}${suffix}`;
  // Currency once, on the upper bound: "520.00 – 540.00 ج.م."
  const plain = formatNumber(min / 100, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${plain} – ${formatEgp(max, locale)}${suffix}`;
}

function stockLabel(variants: ProductVariantSummary[], locale: Locale): string {
  const tracked = variants.filter((v) => v.track_inventory && v.is_active);
  if (tracked.length === 0) return "—";
  const sellBy = tracked[0].sell_by;
  if (tracked.some((v) => v.sell_by !== sellBy)) return "—";
  return formatQuantity(tracked.reduce((sum, v) => sum + v.on_hand, 0), sellBy, locale);
}
