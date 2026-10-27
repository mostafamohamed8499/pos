"use client";

import { useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import type { Locale } from "@/i18n/config";
import { formatQuantity, parseQuantity } from "@/lib/quantity";
import { adjustStock, type AdjustReason } from "../actions";
import type { InventoryItem } from "../types";

export function AdjustStockDialog({
  item,
  storeId,
  onOpenChange,
}: {
  item: InventoryItem | null;
  storeId: string;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={!!item} onOpenChange={onOpenChange}>
      <DialogContent>
        {/* Remount per item so the form and its idempotency key start fresh. */}
        {item && <AdjustForm key={item.variantId} item={item} storeId={storeId} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function AdjustForm({ item, storeId, onDone }: { item: InventoryItem; storeId: string; onDone: () => void }) {
  const t = useTranslations("inventory");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const [pending, startTransition] = useTransition();
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Idempotency key for exactly these inputs: a double-submit or retry of the same values
  // applies once, while any edit makes a new request (so a changed retry isn't swallowed).
  const [clientUuid, setClientUuid] = useState(() => crypto.randomUUID());
  const edited =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setClientUuid(crypto.randomUUID());
    };
  const [reason, setReasonRaw] = useState<AdjustReason>("received");
  const [quantity, setQuantityRaw] = useState("");
  const [unitCost, setUnitCostRaw] = useState("");
  const [note, setNoteRaw] = useState("");
  const setReason = edited(setReasonRaw);
  const setQuantity = edited(setQuantityRaw);
  const setUnitCost = edited(setUnitCostRaw);
  const setNote = edited(setNoteRaw);

  const weight = item.sellBy === "weight";
  const fmt = (q: number) => formatQuantity(q, item.sellBy, locale);
  const parsed = parseQuantity(quantity, item.sellBy, { allowNegative: reason === "correction" });
  const preview =
    parsed === null
      ? null
      : { received: item.onHand + parsed, damaged: item.onHand - parsed, count: parsed, correction: item.onHand + parsed }[reason];

  function submit() {
    startTransition(async () => {
      const result = await adjustStock({
        storeId,
        variantId: item.variantId,
        sellBy: item.sellBy,
        reason,
        quantity,
        unitCost,
        note,
        clientUuid,
      });
      if (result.ok) {
        toast.success(result.data.changed ? t("adjusted") : t("noChange"));
        onDone();
      } else if (result.fieldErrors) {
        setErrors(result.fieldErrors as Record<string, string>);
      } else {
        toast.error(tCommon(result.error === "forbidden" ? "forbidden" : "unexpectedError"));
      }
    });
  }

  const unit = weight ? "kg" : "";
  const name = item.variantName ? `${item.name} — ${item.variantName}` : item.name;

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("adjustTitle", { name })}</DialogTitle>
        <DialogDescription>{t("current", { qty: fmt(item.onHand) })}</DialogDescription>
      </DialogHeader>
      <FieldGroup className="py-4">
        <Field>
          <FieldLabel>{t("reason")}</FieldLabel>
          <RadioGroup value={reason} onValueChange={(v) => setReason(v as AdjustReason)} className="grid grid-cols-2 gap-2">
            {(["received", "damaged", "count", "correction"] as const).map((r) => (
              <label key={r} className="flex items-center gap-2 rounded-md border p-2 text-sm has-data-[state=checked]:border-primary">
                <RadioGroupItem value={r} />
                {t(`reason${r[0].toUpperCase()}${r.slice(1)}` as "reasonReceived")}
              </label>
            ))}
          </RadioGroup>
        </Field>
        <Field data-invalid={!!errors.quantity}>
          <FieldLabel htmlFor="adj-qty">{reason === "count" ? t("countedQuantity") : t("quantity")}</FieldLabel>
          <div className="relative" dir="ltr">
            <Input
              id="adj-qty"
              dir="ltr"
              inputMode={reason === "correction" ? "text" : "decimal"}
              autoFocus
              value={quantity}
              className={unit ? "pe-10" : undefined}
              onChange={(e) => setQuantity(e.target.value)}
            />
            {unit && (
              <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                {locale === "ar" ? "كجم" : "kg"}
              </span>
            )}
          </div>
          {reason === "correction" && <FieldDescription>{t("correctionHint")}</FieldDescription>}
          <FieldError errors={errors.quantity ? [{ message: t(`errors.${errors.quantity}` as "errors.quantity") }] : undefined} />
        </Field>
        {reason === "received" && (
          <Field data-invalid={!!errors.unitCost}>
            <FieldLabel htmlFor="adj-cost">
              {weight ? t("unitCostKg") : t("unitCost")} <span className="text-muted-foreground">({tCommon("optional")})</span>
            </FieldLabel>
            <Input id="adj-cost" dir="ltr" inputMode="decimal" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} />
            <FieldError errors={errors.unitCost ? [{ message: t("errors.unitCost") }] : undefined} />
          </Field>
        )}
        <Field data-invalid={!!errors.note}>
          <FieldLabel htmlFor="adj-note">
            {t("note")} <span className="text-muted-foreground">({tCommon("optional")})</span>
          </FieldLabel>
          <Textarea id="adj-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          <FieldError errors={errors.note ? [{ message: t("errors.note") }] : undefined} />
        </Field>
        {preview !== null && (
          <p className="rounded-md bg-muted p-2 text-sm">{t("result", { from: fmt(item.onHand), to: fmt(preview) })}</p>
        )}
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          {tCommon("cancel")}
        </Button>
        <Button type="submit" disabled={pending || quantity.trim() === ""}>
          {tCommon("save")}
        </Button>
      </DialogFooter>
    </form>
  );
}
