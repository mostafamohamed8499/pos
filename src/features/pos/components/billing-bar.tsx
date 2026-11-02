"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CircleAlertIcon, PauseCircleIcon } from "lucide-react";
import type { Locale } from "@/i18n/config";
import { tillBillingState, type CachedBilling, type TillBillingState } from "@/lib/billing";
import { formatDateTime } from "@/lib/format";

/** The till's billing state, re-evaluated every 30 s from the cached schedule (works offline). */
export function useTillBilling(billing: CachedBilling | null | undefined): TillBillingState {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return tillBillingState(billing, now);
}

/** Warning from 3 days before new sales stop; then the paused notice (returns and closing still work). */
export function TillBillingBar({ state, canFinishCart }: { state: TillBillingState; canFinishCart: boolean }) {
  const t = useTranslations("posBilling");
  const locale = useLocale() as Locale;
  if (state.kind === "ok") return null;
  if (state.kind === "warning") {
    return (
      <div role="status" data-testid="till-billing-warning" className="flex items-center gap-2 border-b bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
        <CircleAlertIcon className="size-4 shrink-0" />
        {t("warning", { date: formatDateTime(state.restrictAt, locale, { dateStyle: "medium", timeStyle: "short" }) })}
      </div>
    );
  }
  return (
    <div role="alert" data-testid="till-billing-paused" className="flex items-start gap-2 border-b bg-destructive/10 px-3 py-2 text-sm">
      <PauseCircleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div>
        <p className="font-medium">{t("pausedTitle")}</p>
        <p>{t("paused")} {canFinishCart && t("finishCart")}</p>
      </div>
    </div>
  );
}
