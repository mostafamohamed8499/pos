"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Discount } from "@/lib/pricing";

/** Discount entry: [٪ | ج.م] toggle + value. Parent parses with parseDiscountInput. */
export function DiscountFields({
  kind,
  text,
  onKind,
  onText,
  invalid,
  id,
}: {
  kind: Discount["kind"];
  text: string;
  onKind: (kind: Discount["kind"]) => void;
  onText: (text: string) => void;
  invalid?: boolean;
  id?: string;
}) {
  const t = useTranslations("pos");
  return (
    <div className="flex gap-2">
      <Input
        id={id}
        inputMode="decimal"
        dir="ltr"
        value={text}
        onChange={(e) => onText(e.target.value)}
        aria-invalid={invalid}
        placeholder="0"
        className="h-11 flex-1 text-center text-lg"
      />
      <div className="flex rounded-lg border p-0.5" role="group" aria-label={t("discountKind")}>
        {(["percent", "amount"] as const).map((k) => (
          <Button
            key={k}
            type="button"
            variant={kind === k ? "default" : "ghost"}
            className="h-10 px-4"
            aria-pressed={kind === k}
            onClick={() => onKind(k)}
          >
            {k === "percent" ? "%" : t("currency")}
          </Button>
        ))}
      </div>
    </div>
  );
}
