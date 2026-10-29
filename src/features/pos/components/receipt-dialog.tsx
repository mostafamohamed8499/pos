"use client";

import { useLocale, useTranslations } from "next-intl";
import { PrinterIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import type { ReceiptData } from "../receipt/receipt-data";
import { ReceiptView } from "../receipt/receipt-view";

/** Shows a receipt on screen (after a sale, or a reprint) with a print button. */
export function ReceiptDialog({
  receipt,
  changeDue,
  onPrint,
  onClose,
  closeLabel,
}: {
  receipt: ReceiptData | null;
  /** Shown big right after a cash sale, so the cashier reads it while counting. */
  changeDue?: number;
  onPrint: (receipt: ReceiptData) => void;
  onClose: () => void;
  closeLabel: string;
}) {
  const t = useTranslations("pos.receipt");
  return (
    <Dialog open={!!receipt} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-md">
        {receipt && (
          <>
            <DialogHeader>
              <DialogTitle>{t("title", { number: receipt.receiptNumber })}</DialogTitle>
              <DialogDescription>{changeDue ? t("changeBanner") : t("preview")}</DialogDescription>
            </DialogHeader>
            {changeDue ? <ChangeBanner amount={changeDue} /> : null}
            <div className="rounded-lg border bg-white py-2 shadow-inner">
              <ReceiptView data={receipt} />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => onPrint(receipt)}>
                <PrinterIcon />
                {t("print")}
              </Button>
              <Button autoFocus onClick={onClose}>
                {closeLabel}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ChangeBanner({ amount }: { amount: number }) {
  const t = useTranslations("pos.receipt");
  const locale = useLocale() as Locale;
  return (
    <div className="flex items-center justify-between rounded-lg bg-amber-100 px-4 py-3 text-2xl font-bold text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <span className="text-lg">{t("change")}</span>
      <span>{formatEgp(amount, locale)}</span>
    </div>
  );
}
