"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { Discount } from "@/lib/pricing";
import { discountToInput, parseDiscountInput } from "../format";
import { DiscountFields } from "./discount-fields";

export function OrderDiscountDialog({
  open,
  current,
  onClose,
  onSave,
}: {
  open: boolean;
  current: Discount | null;
  onClose: () => void;
  onSave: (discount: Discount | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">{open && <Form current={current} onClose={onClose} onSave={onSave} />}</DialogContent>
    </Dialog>
  );
}

function Form({
  current,
  onClose,
  onSave,
}: {
  current: Discount | null;
  onClose: () => void;
  onSave: (discount: Discount | null) => void;
}) {
  const t = useTranslations("pos");
  const [kind, setKind] = useState<Discount["kind"]>(current?.kind ?? "percent");
  const [text, setText] = useState(discountToInput(current));
  const discount = text.trim() === "" ? null : parseDiscountInput(kind, text);
  const invalid = text.trim() !== "" && discount === null;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invalid) onSave(discount);
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("orderDiscount")}</DialogTitle>
        <DialogDescription>{t("orderDiscountHint")}</DialogDescription>
      </DialogHeader>
      <DiscountFields kind={kind} text={text} onKind={setKind} onText={setText} invalid={invalid} />
      <DialogFooter className="sm:justify-between">
        <Button type="button" variant="ghost" onClick={() => onSave(null)} disabled={!current}>
          {t("removeDiscount")}
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={invalid}>
            {t("apply")}
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}
