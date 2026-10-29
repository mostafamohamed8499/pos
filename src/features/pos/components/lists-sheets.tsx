"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { PlayIcon, ReceiptTextIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDirection } from "@/components/ui/direction";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { recentReceipts, type ReceiptSummary } from "../api";
import { priceCart } from "../cart/cart-reducer";
import type { ParkedCart } from "../parked";

/** Held carts on this register: resume or discard. */
export function ParkedSheet({
  open,
  userId,
  carts,
  pricesIncludeTax,
  onClose,
  onResume,
  onDiscard,
}: {
  open: boolean;
  /** The signed-in user: their own orders resume directly; others' need a manager PIN. */
  userId: string;
  carts: ParkedCart[];
  pricesIncludeTax: boolean;
  onClose: () => void;
  onResume: (cart: ParkedCart) => void;
  onDiscard: (cart: ParkedCart) => void;
}) {
  const t = useTranslations("pos.parked");
  const locale = useLocale() as Locale;
  const dir = useDirection();
  const [confirming, setConfirming] = useState<string | null>(null);

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={dir === "rtl" ? "left" : "right"} className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-1 flex-col gap-2 overflow-y-auto px-4 pb-4">
          {carts.length === 0 && <li className="text-sm text-muted-foreground">{t("empty")}</li>}
          {carts.map((c) => (
            <li key={c.clientUuid} className="flex items-center gap-2 rounded-lg border p-3">
              <div className="flex-1">
                <div className="font-medium">
                  {formatEgp(priceCart(c, pricesIncludeTax).total, locale)}
                  {c.customer && <span className="ms-2 text-sm text-muted-foreground">{c.customer.name}</span>}
                </div>
                <div className="text-sm text-muted-foreground">
                  {t("items", { count: formatNumber(c.lines.length, locale) })} ·{" "}
                  {formatDateTime(c.parkedAt, locale, { timeStyle: "short" })}
                </div>
                <div className={c.owner.id === userId ? "text-sm text-muted-foreground" : "text-sm font-medium text-amber-700 dark:text-amber-400"}>
                  {c.owner.id === userId ? t("parkedByMe") : t("parkedBy", { name: c.owner.name ?? t("someone") })}
                </div>
              </div>
              {c.owner.id !== userId ? null : confirming === c.clientUuid ? (
                <Button variant="destructive" onClick={() => onDiscard(c)}>
                  {t("confirmDiscard")}
                </Button>
              ) : (
                <Button variant="ghost" size="icon-lg" aria-label={t("discard")} onClick={() => setConfirming(c.clientUuid)}>
                  <Trash2Icon />
                </Button>
              )}
              <Button className="h-11" variant={c.owner.id === userId ? "default" : "outline"} onClick={() => onResume(c)}>
                {c.owner.id === userId ? <PlayIcon className="rtl:-scale-x-100" /> : <ShieldCheckIcon />}
                {t("resume")}
              </Button>
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  );
}

/** Last receipts of this register, for viewing and reprinting. */
export function ReceiptsSheet({
  open,
  registerId,
  onClose,
  onOpenReceipt,
}: {
  open: boolean;
  registerId: string;
  onClose: () => void;
  onOpenReceipt: (orderId: string) => void;
}) {
  const t = useTranslations("pos.receipts");
  const locale = useLocale() as Locale;
  const dir = useDirection();
  const [list, setList] = useState<ReceiptSummary[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    recentReceipts(registerId)
      .then((r) => {
        if (!live) return;
        setList(r);
        setFailed(false);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [open, registerId]);

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={dir === "rtl" ? "left" : "right"} className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-1 flex-col gap-1 overflow-y-auto px-4 pb-4">
          {failed && <li className="text-sm text-destructive">{t("failed")}</li>}
          {list?.length === 0 && <li className="text-sm text-muted-foreground">{t("empty")}</li>}
          {list?.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => onOpenReceipt(r.id)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-start hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
              >
                <ReceiptTextIcon className="size-4 text-muted-foreground" />
                <span className="flex-1">
                  <span dir="ltr" className="font-medium">
                    {r.receiptNumber}
                  </span>
                  {r.completedAt && (
                    <span className="block text-sm text-muted-foreground">
                      {formatDateTime(r.completedAt, locale, { dateStyle: "short", timeStyle: "short" })}
                    </span>
                  )}
                </span>
                {r.status === "voided" && <Badge variant="destructive">{t("voided")}</Badge>}
                <span className="font-semibold">{formatEgp(r.total, locale)}</span>
              </button>
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  );
}
