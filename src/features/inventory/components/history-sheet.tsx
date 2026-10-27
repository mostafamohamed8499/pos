"use client";

import { useEffect, useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { formatQuantity } from "@/lib/quantity";
import { loadVariantHistory, type MovementRow } from "../actions";
import type { InventoryItem } from "../types";

export function HistorySheet({
  item,
  storeId,
  storeName,
  onOpenChange,
}: {
  item: InventoryItem | null;
  storeId: string;
  storeName: string;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("inventory");
  const locale = useLocale();
  return (
    <Sheet open={!!item} onOpenChange={onOpenChange}>
      {/* Opens from the end side: left in Arabic (RTL), right in English. */}
      <SheetContent side={locale === "ar" ? "left" : "right"} className="w-full gap-0 sm:max-w-lg">
        {item && (
          <>
            <SheetHeader>
              <SheetTitle>
                {t("historyTitle", { name: item.variantName ? `${item.name} — ${item.variantName}` : item.name })}
              </SheetTitle>
              <SheetDescription>{storeName}</SheetDescription>
            </SheetHeader>
            <HistoryList key={`${storeId}-${item.variantId}`} item={item} storeId={storeId} />
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function HistoryList({ item, storeId }: { item: InventoryItem; storeId: string }) {
  const t = useTranslations("inventory");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const [rows, setRows] = useState<MovementRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();

  function load(beforeSeq: number | null) {
    startTransition(async () => {
      const result = await loadVariantHistory(storeId, item.variantId, beforeSeq);
      if (!result.ok) return setFailed(true);
      setTotal(result.data.total);
      setRows((prev) => {
        if (beforeSeq === null) return result.data.rows;
        const seen = new Set((prev ?? []).map((m) => m.id));
        return [...(prev ?? []), ...result.data.rows.filter((m) => !seen.has(m.id))];
      });
    });
  }

  // Fetch once on open (external data, so an effect is the right tool here).
  useEffect(() => load(null), []); // eslint-disable-line react-hooks/exhaustive-deps

  const fmt = (q: number, signed = false) =>
    `${signed && q > 0 ? "+" : ""}${formatQuantity(q, item.sellBy, locale)}`;
  const label = (m: MovementRow) =>
    m.reasonCode
      ? t(`reasonCode.${m.reasonCode}` as "reasonCode.received")
      : t(`type.${m.type}` as "type.opening");

  if (failed) return <p className="p-4 text-sm text-destructive">{tCommon("unexpectedError")}</p>;
  if (rows === null) {
    return (
      <div className="flex flex-col gap-2 p-4">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-12" />
        ))}
      </div>
    );
  }
  if (rows.length === 0) return <p className="p-4 text-sm text-muted-foreground">{t("historyEmpty")}</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <ol className="divide-y">
        {rows.map((m) => (
          <li key={m.id} className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 px-4 py-3 text-sm">
            <span className="font-medium">{label(m)}</span>
            <span dir="ltr" className={`text-end font-medium tabular-nums ${m.qtyDelta < 0 ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}>
              {fmt(m.qtyDelta, true)}
            </span>
            <span className="text-xs text-muted-foreground">
              {formatDateTime(m.createdAt, locale)}
              {m.actorName ? ` · ${m.actorName}` : ""}
            </span>
            <span className="text-end text-xs text-muted-foreground tabular-nums">
              {t("colBalance")}: {fmt(m.balanceAfter)}
            </span>
            {m.note && <span className="col-span-2 text-xs text-muted-foreground">{m.note}</span>}
          </li>
        ))}
      </ol>
      {rows.length < total && (
        <div className="p-4">
          <Button variant="outline" className="w-full" disabled={pending} onClick={() => load(rows.at(-1)!.seq)}>
            {t("loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
