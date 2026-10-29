"use client";

import { useLocale, useTranslations } from "next-intl";
import { AlertTriangleIcon, CloudIcon, CloudOffIcon, RefreshCwIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDirection } from "@/components/ui/direction";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { cn } from "@/lib/utils";
import { errorKey } from "../format";
import { getMeta } from "../offline/db";
import { useLive, useNavigatorOnline, useOutboxCounts, useSyncState } from "../offline/hooks";
import { useTill } from "../offline/till-context";

/** Online/offline dot and the count of sales waiting to sync. */
export function SyncIndicator({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("pos.sync");
  const locale = useLocale() as Locale;
  const { db, engine } = useTill();
  const state = useSyncState(engine);
  const counts = useOutboxCounts(db);
  const navOnline = useNavigatorOnline();
  const online = navOnline && (state?.online ?? true);
  const label = !online ? t("offline") : counts.failed ? t("issues") : counts.pending ? t("syncing") : t("online");
  return (
    <Button variant="ghost" size="sm" onClick={onOpen} aria-label={t("title")} className="gap-1.5">
      {online ? <CloudIcon className="text-emerald-600" /> : <CloudOffIcon className="text-amber-600" />}
      <span className="max-md:sr-only">{label}</span>
      {counts.pending > 0 && <Badge variant="secondary">{formatNumber(counts.pending, locale)}</Badge>}
      {counts.failed > 0 && <Badge variant="destructive">{formatNumber(counts.failed, locale)}</Badge>}
    </Button>
  );
}

/** What this till hasn't synced yet, and why. */
export function SyncSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations("pos.sync");
  const tErrors = useTranslations("pos.errors");
  const locale = useLocale() as Locale;
  const dir = useDirection();
  const { db, engine } = useTill();
  const state = useSyncState(engine);
  const navOnline = useNavigatorOnline();
  const rows = useLive(() => db.outbox.where("status").anyOf("pending", "syncing", "failed").toArray(), [db], []);
  const sales = useLive(() => db.sales.where("syncStatus").anyOf("pending", "syncing", "failed").toArray(), [db], []);
  const persisted = useLive(() => getMeta<boolean>(db, "persisted"), [db], undefined);
  const online = navOnline && (state?.online ?? true);
  const byUuid = new Map(sales.map((s) => [s.clientUuid, s]));

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={dir === "rtl" ? "left" : "right"} className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>
            {online ? t("onlineDescription") : t("offlineDescription")}
            {state?.lastSyncAt && (
              <span className="block">
                {t("lastSync", { time: formatDateTime(state.lastSyncAt, locale, { dateStyle: "short", timeStyle: "short" }) })}
              </span>
            )}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4">
          {state?.authExpired && <Notice text={t("authExpired")} />}
          {state?.evicted && <Notice text={t("evicted")} />}
          {persisted === false && <Notice text={t("notPersisted")} subtle />}
          <Button onClick={() => void engine.run()} disabled={state?.running} className="self-start">
            <RefreshCwIcon className={cn(state?.running && "animate-spin")} />
            {t("syncNow")}
          </Button>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("allSynced")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {rows.map((r) => {
                const sale = r.kind === "sale" ? byUuid.get(r.ref) : null;
                return (
                  <li key={r.seq} className="rounded-lg border p-3 text-sm">
                    <div className="flex items-center gap-2">
                      <span className="flex-1 font-medium" dir={sale ? "ltr" : undefined}>
                        {sale ? sale.receiptNumber : t(`kinds.${r.kind}`)}
                      </span>
                      {sale && <span>{formatEgp(sale.total, locale)}</span>}
                      <Badge variant={r.status === "failed" ? "destructive" : "secondary"}>{t(`status.${r.status}`)}</Badge>
                    </div>
                    <div className="text-muted-foreground">
                      {formatDateTime(r.createdAt, locale, { dateStyle: "short", timeStyle: "short" })}
                      {r.lastError && r.status === "failed" && <> · {tErrors(errorKey(r.lastError.hint, "x"))}</>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Notice({ text, subtle }: { text: string; subtle?: boolean }) {
  return (
    <p
      role="status"
      className={cn(
        "flex gap-2 rounded-lg p-3 text-sm",
        subtle ? "bg-muted text-muted-foreground" : "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
      )}
    >
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
      {text}
    </p>
  );
}
