import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { HistoryIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ProductForm } from "@/features/catalog/components/product-form";
import { loadCategoryOptions, loadProductForm } from "@/features/catalog/product-loader";
import type { Locale } from "@/i18n/config";
import { requireAppContext } from "@/lib/auth";
import { formatQuantity } from "@/lib/quantity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ProductPage({ params }: PageProps<"/products/[id]">) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const ctx = await requireAppContext();
  const locale = (await getLocale()) as Locale;
  const t = await getTranslations("products");

  const product = await loadProductForm(id);
  if (!product) notFound();
  const categories = await loadCategoryOptions(locale, product.categoryId);

  // Stock in every branch this user can see (RLS-filtered).
  const supabase = await createClient();
  const variantIds = product.variants.map((v) => v.id!);
  const { data: levels, error } = await supabase
    .from("inventory_levels")
    .select("store_id, variant_id, on_hand")
    .in("variant_id", variantIds);
  if (error) throw error;

  const variantLabel = (variantId: string) => {
    const v = product.variants.find((x) => x.id === variantId)!;
    return (locale === "en" && v.nameEn ? v.nameEn : v.nameAr) || product.nameAr;
  };
  const storeName = (storeId: string) => ctx.stores.find((s) => s.id === storeId)?.name ?? "—";
  const sellBy = (variantId: string) => product.variants.find((x) => x.id === variantId)!.sellBy;

  return (
    <div className="flex flex-col gap-4">
      <ProductForm
        key={product.version}
        initial={product}
        orgId={ctx.org.id}
        categories={categories}
        canEdit={ctx.canEdit}
      />

      <Card className="mx-auto w-full max-w-5xl">
        <CardHeader>
          <CardTitle>{t("stockByBranch")}</CardTitle>
        </CardHeader>
        <CardContent>
          {levels.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noStockYet")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("colProduct")}</TableHead>
                  <TableHead>{t("colStock")}</TableHead>
                  <TableHead className="w-0" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {levels.map((l) => (
                  <TableRow key={`${l.store_id}-${l.variant_id}`}>
                    <TableCell>
                      <div className="font-medium">{variantLabel(l.variant_id)}</div>
                      <div className="text-xs text-muted-foreground">{storeName(l.store_id)}</div>
                    </TableCell>
                    <TableCell>{formatQuantity(l.on_hand, sellBy(l.variant_id), locale)}</TableCell>
                    <TableCell>
                      {l.store_id === ctx.store?.id && (
                        <Button variant="ghost" size="sm" asChild>
                          <Link href={`/inventory?history=${l.variant_id}`}>
                            <HistoryIcon />
                            {t("history")}
                          </Link>
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
