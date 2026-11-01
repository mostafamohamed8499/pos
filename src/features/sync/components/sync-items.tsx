"use client";

import { useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CheckIcon, RotateCcwIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorKey } from "@/features/pos/format";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { resolveItem, retryFailure } from "../actions";
import type { SyncFailure, SyncFlag } from "../queries";

/** A sale the server refused: retry it from the stored copy, or close it with a note. */
export function FailureRow({ failure }: { failure: SyncFailure }) {
  const t = useTranslations("syncIssues");
  const tErrors = useTranslations("pos.errors");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const [pending, startTransition] = useTransition();
  const [closing, setClosing] = useState(false);
  const [note, setNote] = useState("");

  function retry() {
    startTransition(async () => {
      const res = await retryFailure(failure.clientUuid);
      if (!res.ok) return void toast.error(tCommon(res.error as "unexpectedError"));
      if (res.data.receiptNumber) toast.success(t("failures.retried", { receipt: res.data.receiptNumber }));
      else toast.error(t("failures.retryFailed", { reason: tErrors(errorKey(res.data.hint, "x")) }));
    });
  }

  function dismiss() {
    startTransition(async () => {
      const res = await resolveItem({ kind: "failure", id: failure.clientUuid, note });
      if (!res.ok) return void toast.error(tCommon(res.error as "unexpectedError"));
      toast.success(t("failures.dismissed"));
    });
  }

  return (
    <li className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{failure.registerName}</span>
        <span>{t(`failures.kinds.${failure.kind}` as "failures.kinds.sale")}</span>
        {failure.receiptSeq !== null && <span dir="ltr">#{failure.receiptSeq}</span>}
        {failure.total !== null && <span>{formatEgp(failure.total, locale)}</span>}
        <span className="text-destructive">{tErrors(errorKey(failure.hint, "x"))}</span>
        <span className="ms-auto text-muted-foreground">
          {t("failures.attempts", { count: formatNumber(failure.attempts, locale) })} ·{" "}
          {formatDateTime(failure.lastAt, locale, { dateStyle: "short", timeStyle: "short" })}
        </span>
      </div>
      {closing ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            dismiss();
          }}
        >
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("failures.dismissNote")} aria-label={t("failures.dismissNote")} maxLength={500} />
          <Button type="submit" disabled={pending || !note.trim()}>
            {t("failures.dismiss")}
          </Button>
        </form>
      ) : (
        <div className="flex gap-2">
          <Button size="sm" onClick={retry} disabled={pending}>
            <RotateCcwIcon />
            {t("failures.retry")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setClosing(true)} disabled={pending}>
            {t("failures.dismiss")}
          </Button>
        </div>
      )}
    </li>
  );
}

/** Something recorded as it happened offline that a manager should look at. */
export function FlagRow({ flag }: { flag: SyncFlag }) {
  const t = useTranslations("syncIssues");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const [pending, startTransition] = useTransition();
  const detail = flag.detail as { on_hand?: number; sold_price?: number; current_price?: number; printed?: string; stored?: string };

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border p-3 text-sm">
      <span className="font-medium">{t(`flags.kinds.${flag.kind}` as "flags.kinds.negative_stock")}</span>
      {flag.receiptNumber && <span dir="ltr">{flag.receiptNumber}</span>}
      {flag.variantName && <span>{flag.variantName}</span>}
      {detail.sold_price !== undefined && detail.current_price !== undefined && (
        <span className="text-muted-foreground">
          {formatEgp(detail.sold_price, locale)} → {formatEgp(detail.current_price, locale)}
        </span>
      )}
      {detail.on_hand !== undefined && <span className="text-muted-foreground">{formatNumber(detail.on_hand, locale)}</span>}
      {detail.printed && detail.stored && (
        <span dir="ltr" className="text-muted-foreground">
          {detail.printed} → {detail.stored}
        </span>
      )}
      <span className="ms-auto text-muted-foreground">{formatDateTime(flag.createdAt, locale, { dateStyle: "short", timeStyle: "short" })}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const res = await resolveItem({ kind: "flag", id: flag.id, note: "" });
            if (!res.ok) toast.error(tCommon(res.error as "unexpectedError"));
          })
        }
      >
        <CheckIcon />
        {t("flags.resolve")}
      </Button>
    </li>
  );
}
