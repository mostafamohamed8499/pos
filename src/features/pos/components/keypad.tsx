"use client";

import { DeleteIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Touch keypad that edits a text value. Always laid out left-to-right, like a phone keypad. */
export function Keypad({
  value,
  onChange,
  decimal = true,
  maxLength = 12,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  decimal?: boolean;
  maxLength?: number;
  className?: string;
}) {
  const t = useTranslations("pos");
  const press = (key: string) => {
    if (key === "back") return onChange(value.slice(0, -1));
    if (key === "." && (!decimal || value.includes("."))) return;
    if (value.length >= maxLength) return;
    onChange(key === "." && value === "" ? "0." : value + key);
  };
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", decimal ? "." : "", "0", "back"];
  return (
    <div dir="ltr" className={cn("grid grid-cols-3 gap-2", className)}>
      {keys.map((k) =>
        k === "" ? (
          <span key="gap" />
        ) : (
          <Button
            key={k}
            type="button"
            variant="outline"
            className="h-12 text-lg"
            onClick={() => press(k)}
            aria-label={k === "back" ? t("backspace") : undefined}
          >
            {k === "back" ? <DeleteIcon className="size-5" /> : k}
          </Button>
        ),
      )}
    </div>
  );
}
