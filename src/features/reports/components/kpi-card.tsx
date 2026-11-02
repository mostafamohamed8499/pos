"use client";

import { useLocale, useTranslations } from "next-intl";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import type { Locale } from "@/i18n/config";
import { changeBp } from "@/lib/business-day";
import { cn } from "@/lib/utils";
import { formatCell } from "../format";
import type { Kpi } from "../table";

/** A measure with its change against the comparison period (green = better). */
export function KpiCard({ kpi, compareLabel }: { kpi: Kpi; compareLabel?: string }) {
  const t = useTranslations("reports");
  const locale = useLocale() as Locale;
  const change = kpi.previous != null && kpi.value != null ? changeBp(kpi.value, kpi.previous) : null;
  const better = change != null && change !== 0 && (change > 0) !== !!kpi.inverse;
  return (
    <Card className="gap-1 py-3">
      <CardContent className="flex flex-col gap-1 px-4">
        <span className="text-xs text-muted-foreground">{kpi.label}</span>
        <span dir="ltr" className="text-start text-xl font-semibold tabular-nums">{formatCell(kpi.value, kpi.kind, locale)}</span>
        {kpi.previous !== undefined && (
          <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {change != null && change !== 0 && (
              <span className={cn("inline-flex items-center font-medium", better ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
                {change > 0 ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />}
                <span dir="ltr">{formatCell(Math.abs(change), "percent", locale)}</span>
              </span>
            )}
            <span>{compareLabel ?? t("kpi.previous")}: <span dir="ltr">{formatCell(kpi.previous ?? null, kpi.kind, locale)}</span></span>
          </span>
        )}
      </CardContent>
    </Card>
  );
}
