"use client";

import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { useUrlParams } from "@/components/data/use-url-params";

/** From / to days bound to ?from=&to= (YYYY-MM-DD). */
export function DateRange({ from, to }: { from: string; to: string }) {
  const t = useTranslations("controls");
  const { setParams } = useUrlParams();
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <label className="flex items-center gap-1.5">
        <span>{t("from")}</span>
        <Input type="date" dir="ltr" className="h-9 w-40" value={from} max={to} onChange={(e) => setParams({ from: e.target.value })} />
      </label>
      <label className="flex items-center gap-1.5">
        <span>{t("to")}</span>
        <Input type="date" dir="ltr" className="h-9 w-40" value={to} min={from} onChange={(e) => setParams({ to: e.target.value })} />
      </label>
    </div>
  );
}
