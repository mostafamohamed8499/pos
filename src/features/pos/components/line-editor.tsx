"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { MinusIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Locale } from "@/i18n/config";
import { formatEgp, parseEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import type { Discount } from "@/lib/pricing";
import { formatQuantity } from "@/lib/quantity";
import type { CartLine } from "../cart/cart-reducer";
import { discountToInput, parseDiscountInput, unitPriceLabel, variantLabel } from "../format";
import { DiscountFields } from "./discount-fields";
import { WeightInput } from "./weight-dialog";

/** price: a new unit price (or per kg) when the member may override it; null = back to the catalog price. */
export type LineEdit = { quantity?: number; discount: Discount | null; price?: number | null };

export function LineEditorDialog({
  line,
  canOverride = false,
  onClose,
  onSave,
  onRemove,
}: {
  line: CartLine | null;
  /** The member may change the price (allowed, or with an approval). */
  canOverride?: boolean;
  onClose: () => void;
  onSave: (key: string, edit: LineEdit) => void;
  onRemove: (key: string) => void;
}) {
  return (
    <Dialog open={!!line} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        {line && <LineEditor key={line.key} line={line} canOverride={canOverride} onClose={onClose} onSave={onSave} onRemove={onRemove} />}
      </DialogContent>
    </Dialog>
  );
}

function LineEditor({
  line,
  canOverride,
  onClose,
  onSave,
  onRemove,
}: {
  line: CartLine;
  canOverride: boolean;
  onClose: () => void;
  onSave: (key: string, edit: LineEdit) => void;
  onRemove: (key: string) => void;
}) {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  const v = line.variant;
  const [pieces, setPieces] = useState(String(line.quantity));
  const [kind, setKind] = useState<Discount["kind"]>(line.discount?.kind ?? "percent");
  const [discountText, setDiscountText] = useState(discountToInput(line.discount));

  const [priceText, setPriceText] = useState(line.priceOverride != null ? (line.priceOverride / 100).toFixed(2) : "");
  const price = priceText.trim() === "" ? null : parseEgp(priceText);
  const priceInvalid = priceText.trim() !== "" && price === null;
  const discount = discountText.trim() === "" ? null : parseDiscountInput(kind, discountText);
  const discountInvalid = discountText.trim() !== "" && discount === null;
  const parsedPieces = /^\d+$/.test(normalizeNumberInput(pieces)) ? Number(normalizeNumberInput(pieces)) : null;
  const piecesInvalid = parsedPieces === null || parsedPieces < 1 || parsedPieces > 100_000;

  function save(grams?: number) {
    if (discountInvalid || priceInvalid) return;
    if (line.scale) return onSave(line.key, { discount });
    const priceEdit = canOverride ? { price } : {};
    if (v.sellBy === "unit") {
      if (piecesInvalid) return;
      return onSave(line.key, { quantity: parsedPieces!, discount, ...priceEdit });
    }
    onSave(line.key, { quantity: grams ?? line.quantity, discount, ...priceEdit });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{variantLabel(v, locale)}</DialogTitle>
        <DialogDescription>{unitPriceLabel(v, locale, t("perKg"))}</DialogDescription>
      </DialogHeader>

      {line.scale ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm">
          {t("scaleLine", { weight: formatQuantity(line.quantity, "weight", locale) })}
          {line.scale.price !== null && ` · ${formatEgp(line.scale.price, locale)}`}
        </p>
      ) : v.sellBy === "unit" ? (
        <div className="flex items-center justify-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            className="size-12"
            aria-label={t("decrease")}
            onClick={() => setPieces(String(Math.max(1, (parsedPieces ?? 1) - 1)))}
          >
            <MinusIcon />
          </Button>
          <Input
            autoFocus
            inputMode="numeric"
            dir="ltr"
            value={pieces}
            onChange={(e) => setPieces(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
            aria-label={t("quantity")}
            aria-invalid={piecesInvalid}
            className="h-12 w-28 text-center text-2xl"
          />
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            className="size-12"
            aria-label={t("increase")}
            onClick={() => setPieces(String((parsedPieces ?? 0) + 1))}
          >
            <PlusIcon />
          </Button>
        </div>
      ) : (
        <WeightInput variant={v} initialGrams={line.quantity} onSubmit={(g) => save(g)} autoFocus={false} />
      )}

      {canOverride && !line.scale && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="line-price">{v.sellBy === "weight" ? t("overridePricePerKg") : t("overridePrice")}</Label>
          <Input
            id="line-price"
            inputMode="decimal"
            dir="ltr"
            placeholder={(v.unitPrice / 100).toFixed(2)}
            value={priceText}
            onChange={(e) => setPriceText(e.target.value)}
            aria-invalid={priceInvalid}
          />
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="line-discount">{t("lineDiscount")}</Label>
        <DiscountFields
          id="line-discount"
          kind={kind}
          text={discountText}
          onKind={setKind}
          onText={setDiscountText}
          invalid={discountInvalid}
        />
      </div>

      <DialogFooter className="sm:justify-between">
        <Button type="button" variant="destructive" onClick={() => onRemove(line.key)}>
          <Trash2Icon />
          {t("removeLine")}
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t("cancel")}
          </Button>
          {v.sellBy === "weight" && !line.scale ? (
            <Button type="submit" form="weight-form" disabled={discountInvalid}>
              {t("save")}
            </Button>
          ) : (
            <Button type="button" onClick={() => save()} disabled={discountInvalid || (v.sellBy === "unit" && !line.scale && piecesInvalid)}>
              {t("save")}
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  );
}
