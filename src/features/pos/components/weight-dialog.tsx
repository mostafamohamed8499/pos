"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import { weightGross } from "@/lib/pricing";
import { parseQuantity } from "@/lib/quantity";
import { formatWeight } from "@/lib/weight";
import { unitPriceLabel, variantLabel } from "../format";
import type { PosVariant } from "../types";
import { Keypad } from "./keypad";

const PRESETS = [125, 250, 500, 1000];
const MAX_GRAMS = 1_000_000;

/** Grams from a typed value in g (whole) or kg (up to 3 decimals), or null. */
export function parseWeightInput(text: string, unit: "g" | "kg"): number | null {
  if (unit === "kg") {
    const grams = parseQuantity(text, "weight");
    return grams !== null && grams >= 1 && grams <= MAX_GRAMS ? grams : null;
  }
  const s = normalizeNumberInput(text);
  if (!/^\d+$/.test(s)) return null;
  const grams = Number(s);
  return grams >= 1 && grams <= MAX_GRAMS ? grams : null;
}

/** Weight entry (g / kg toggle, presets, keypad) with a live price. Used by the weigh dialog and the line editor. */
export function WeightInput({
  variant,
  initialGrams,
  onSubmit,
  autoFocus = true,
}: {
  variant: PosVariant;
  initialGrams?: number;
  onSubmit: (grams: number) => void;
  autoFocus?: boolean;
}) {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  const [unit, setUnit] = useState<"g" | "kg">("g");
  const [text, setText] = useState(initialGrams ? String(initialGrams) : "");
  const grams = parseWeightInput(text, unit);

  function switchUnit(next: "g" | "kg") {
    if (next === unit) return;
    // Keep the same weight when switching units.
    if (grams !== null) setText(next === "kg" ? String(grams / 1000) : String(grams));
    setUnit(next);
  }

  return (
    <form
      id="weight-form"
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (grams !== null) onSubmit(grams);
      }}
    >
      <div className="flex gap-2">
        <Input
          autoFocus={autoFocus}
          inputMode="decimal"
          dir="ltr"
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label={t("weight")}
          aria-invalid={text !== "" && grams === null}
          className="h-12 flex-1 text-center text-2xl"
        />
        <div className="flex rounded-lg border p-0.5" role="group" aria-label={t("unit")}>
          {(["g", "kg"] as const).map((u) => (
            <Button
              key={u}
              type="button"
              variant={unit === u ? "default" : "ghost"}
              className="h-11 px-4"
              aria-pressed={unit === u}
              onClick={() => switchUnit(u)}
            >
              {t(u === "g" ? "grams" : "kilograms")}
            </Button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-4 gap-2">
        {PRESETS.map((g) => (
          <Button key={g} type="button" variant="secondary" className="h-11" onClick={() => onSubmit(g)}>
            {formatWeight(g, locale)}
          </Button>
        ))}
      </div>
      <Keypad value={text} onChange={setText} decimal={unit === "kg"} />
      <div className="flex items-center justify-between rounded-lg bg-muted px-3 py-2 text-sm">
        <span>{grams !== null ? formatWeight(grams, locale) : "—"}</span>
        <span className="text-lg font-semibold">
          {grams !== null ? formatEgp(weightGross(grams, variant.unitPrice), locale) : "—"}
        </span>
      </div>
    </form>
  );
}

export function WeightDialog({
  variant,
  onClose,
  onAdd,
}: {
  variant: PosVariant | null;
  onClose: () => void;
  onAdd: (variant: PosVariant, grams: number) => void;
}) {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  return (
    <Dialog open={!!variant} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        {variant && (
          <>
            <DialogHeader>
              <DialogTitle>{variantLabel(variant, locale)}</DialogTitle>
              <DialogDescription>{unitPriceLabel(variant, locale, t("perKg"))}</DialogDescription>
            </DialogHeader>
            <WeightInput key={variant.variantId} variant={variant} onSubmit={(g) => onAdd(variant, g)} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button type="submit" form="weight-form" size="lg">
                {t("addToCart")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
