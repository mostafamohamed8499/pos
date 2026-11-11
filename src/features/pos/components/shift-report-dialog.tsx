"use client";

import { useTranslations } from "next-intl";
import { PrinterIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ShiftReportData } from "../receipt/doc";
import { PrintView } from "../receipt/doc-view";

/** An X- or Z-report on screen, with a print button (80 mm). */
export function ShiftReportDialog({
  data,
  onPrint,
  onClose,
}: {
  data: ShiftReportData | null;
  onPrint: (data: ShiftReportData) => void;
  onClose: () => void;
}) {
  const t = useTranslations("pos.shiftReport");
  const tPos = useTranslations("pos");
  return (
    <Dialog open={!!data} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{data?.kind === "z" ? t("zTitle") : t("xTitle")}</DialogTitle>
        </DialogHeader>
        {data && (
          <div className="rounded-md border bg-white">
            <PrintView job={{ kind: "shift", data }} />
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {tPos("close")}
          </Button>
          <Button onClick={() => data && onPrint(data)}>
            <PrinterIcon />
            {t("print")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
