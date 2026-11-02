"use client";

import { useLocale, useTranslations } from "next-intl";
import { ArrowDownIcon, ArrowUpIcon, MinusIcon } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import type { Locale } from "@/i18n/config";
import { changeBp } from "@/lib/business-day";
import { cn } from "@/lib/utils";
import { formatCell } from "../format";
import type { ColumnKind } from "../table";

function Delta({ value, previous, label, kind, inverse }: {
  value: number | null; previous: number | null; label: string; kind: ColumnKind; inverse?: boolean;
}) {
  const locale = useLocale() as Locale;
  const change = value != null && previous != null ? changeBp(value, previous) : null;
  const better = change != null && change !== 0 && (change > 0) !== !!inverse;
  return (
    <span className="flex flex-wrap items-center gap-1" title={`${label}: ${formatCell(previous, kind, locale)}`}>
      {change == null || change === 0 ? (
        <MinusIcon className="size-3" />
      ) : (
        <span className={cn("inline-flex items-center font-medium", better ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
          {change > 0 ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />}
          <span dir="ltr">{formatCell(Math.abs(change), "percent", locale)}</span>
        </span>
      )}
      <span>{label}</span>
    </span>
  );
}

/** Today's measure, with its change against yesterday and the same weekday last week (same time of day). */
export function DashboardKpi({ label, kind, today, yesterday, lastWeek, inverse }: {
  label: string; kind: ColumnKind; today: number | null; yesterday: number | null; lastWeek: number | null; inverse?: boolean;
}) {
  const t = useTranslations("dashboard");
  const locale = useLocale() as Locale;
  return (
    <Card className="gap-1 py-3">
      <CardContent className="flex flex-col gap-1 px-4">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span dir="ltr" className="text-start text-2xl font-semibold tabular-nums">{formatCell(today, kind, locale)}</span>
        <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <Delta value={today} previous={yesterday} kind={kind} inverse={inverse} label={t("vsYesterday")} />
          <Delta value={today} previous={lastWeek} kind={kind} inverse={inverse} label={t("vsLastWeek")} />
        </span>
      </CardContent>
    </Card>
  );
}
