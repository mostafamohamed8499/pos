"use client";

import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { HistoryIcon, SlidersHorizontalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StockBadge } from "@/components/data/stock-badge";
import type { Locale } from "@/i18n/config";
import { formatQuantity } from "@/lib/quantity";
import type { InventoryItem } from "../types";
import { AdjustStockDialog } from "./adjust-stock-dialog";
import { HistorySheet } from "./history-sheet";

export function InventoryTable({
  items,
  storeId,
  storeName,
  canEdit,
  showShortfall = false,
  historyItem = null,
}: {
  items: InventoryItem[];
  storeId: string;
  storeName: string;
  canEdit: boolean;
  showShortfall?: boolean;
  /** Opened from a link (?history=<variantId>). */
  historyItem?: InventoryItem | null;
}) {
  const t = useTranslations("inventory");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [adjusting, setAdjusting] = useState<InventoryItem | null>(null);
  const [history, setHistory] = useState<InventoryItem | null>(historyItem);

  const fmt = (q: number, item: InventoryItem) => formatQuantity(q, item.sellBy, locale);

  function closeHistory() {
    setHistory(null);
    if (searchParams.has("history")) {
      const next = new URLSearchParams(searchParams.toString());
      next.delete("history");
      router.replace(next.size ? `${pathname}?${next}` : pathname, { scroll: false });
    }
  }

  return (
    <>
      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("colItem")}</TableHead>
              <TableHead>{t("colOnHand")}</TableHead>
              <TableHead className="max-md:hidden">{t("colThreshold")}</TableHead>
              {showShortfall && <TableHead>{t("colShortfall")}</TableHead>}
              <TableHead>{t("colStatus")}</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <TableRow key={item.variantId}>
                <TableCell className="max-w-72">
                  <div className="truncate font-medium">
                    {item.name}
                    {item.variantName && <span className="text-muted-foreground"> — {item.variantName}</span>}
                  </div>
                  {(item.sku || item.barcode) && (
                    <div dir="ltr" className="truncate text-start text-xs text-muted-foreground rtl:text-end">
                      {[item.sku, item.barcode].filter(Boolean).join(" · ")}
                    </div>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap tabular-nums">{fmt(item.onHand, item)}</TableCell>
                <TableCell className="whitespace-nowrap text-muted-foreground tabular-nums max-md:hidden">
                  {item.threshold === null ? "—" : fmt(item.threshold, item)}
                </TableCell>
                {showShortfall && (
                  <TableCell className="whitespace-nowrap tabular-nums">
                    {item.threshold === null ? "—" : fmt(Math.max(0, item.threshold - item.onHand), item)}
                  </TableCell>
                )}
                <TableCell>
                  <StockBadge status={item.status} />
                </TableCell>
                <TableCell>
                  <div className="flex justify-end gap-1">
                    {canEdit && (
                      <Button variant="outline" size="sm" onClick={() => setAdjusting(item)}>
                        <SlidersHorizontalIcon />
                        <span className="max-sm:sr-only">{t("adjust")}</span>
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => setHistory(item)}>
                      <HistoryIcon />
                      <span className="max-lg:sr-only">{t("history")}</span>
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {canEdit && <AdjustStockDialog item={adjusting} storeId={storeId} onOpenChange={(open) => !open && setAdjusting(null)} />}
      <HistorySheet item={history} storeId={storeId} storeName={storeName} onOpenChange={(open) => !open && closeHistory()} />
    </>
  );
}
