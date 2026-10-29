import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FailureRow, FlagRow } from "@/features/sync/components/sync-items";
import { openSyncItems, registerHealth } from "@/features/sync/queries";
import type { Locale } from "@/i18n/config";
import { requireEditor } from "@/lib/auth";
import { formatDateTime, formatNumber } from "@/lib/format";

// Owners/managers: how each register syncs, the sales the server refused (kept here too, so they
// survive the till), and what offline selling recorded for review.
export default async function SyncPage() {
  const ctx = await requireEditor();
  const t = await getTranslations("syncIssues");
  const locale = (await getLocale()) as Locale;
  const [registers, { failures, flags }] = await Promise.all([registerHealth(ctx), openSyncItems(ctx)]);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("registers.title")}</CardTitle>
        </CardHeader>
        <CardContent>
          {registers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("registers.empty")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {registers.map((r) => (
                <li key={r.registerId} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border p-3 text-sm">
                  <span className="font-medium">
                    {r.storeName} · {r.registerName}
                  </span>
                  <span className="text-muted-foreground">
                    {r.lastSeenAt
                      ? t("registers.lastSeen", { time: formatDateTime(r.lastSeenAt, locale, { dateStyle: "short", timeStyle: "short" }) })
                      : t("registers.never")}
                  </span>
                  {r.pendingCount > 0 && <Badge variant="secondary">{t("registers.pending", { count: formatNumber(r.pendingCount, locale) })}</Badge>}
                  {r.failedCount > 0 && <Badge variant="destructive">{t("registers.failed", { count: formatNumber(r.failedCount, locale) })}</Badge>}
                  <span className="ms-auto">
                    {r.stale ? <Badge variant="destructive">{t("registers.stale")}</Badge> : <Badge variant="outline">{t("registers.healthy")}</Badge>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("failures.title")}</CardTitle>
        </CardHeader>
        <CardContent>
          {failures.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("failures.empty")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {failures.map((f) => (
                <FailureRow key={f.clientUuid} failure={f} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("flags.title")}</CardTitle>
          <CardDescription>{formatNumber(flags.length, locale)}</CardDescription>
        </CardHeader>
        <CardContent>
          {flags.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("flags.empty")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {flags.map((f) => (
                <FlagRow key={f.id} flag={f} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
