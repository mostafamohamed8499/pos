import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { TriangleAlertIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { registerHealth, syncAlertHours } from "@/features/sync/queries";
import { requireAppContext } from "@/lib/auth";
import { formatNumber } from "@/lib/format";
import { trialDaysLeft } from "@/lib/subscription";

// Placeholder home until the dashboard (Phase 6) and sell screen (Phase 3) exist.
export default async function HomePage() {
  const ctx = await requireAppContext();
  const t = await getTranslations("home");
  const tRoles = await getTranslations("roles");
  const tSub = await getTranslations("subscription");
  const locale = await getLocale();
  const tSync = await getTranslations("syncIssues");
  // Owners/managers: registers that stopped syncing (offline too long, or holding old sales).
  const stale = (await registerHealth(ctx)).filter((r) => r.stale);

  const daysLeft =
    ctx.subscription?.status === "trialing" && ctx.subscription.trialEndsAt
      ? trialDaysLeft(ctx.subscription.trialEndsAt)
      : null;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">
        {t("welcome", { name: ctx.user.fullName ?? ctx.user.email ?? "" })}
      </h1>

      {stale.length > 0 && (
        <Link href="/sync" role="alert" className="flex gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm hover:bg-destructive/15">
          <TriangleAlertIcon className="mt-0.5 size-5 shrink-0 text-destructive" />
          <span>
            <span className="block font-semibold">{tSync("banner.title")}</span>
            {tSync("banner.description", {
              registers: stale.map((r) => `${r.storeName} · ${r.registerName}`).join("، "),
              hours: formatNumber(await syncAlertHours(ctx), locale),
            })}
          </span>
        </Link>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader>
            <CardDescription>{t("store")}</CardDescription>
            <CardTitle>{ctx.store?.name ?? "—"}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>{t("role")}</CardDescription>
            <CardTitle>{tRoles(ctx.role)}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>{t("subscriptionStatus")}</CardDescription>
            <CardTitle className="flex flex-wrap items-center gap-2">
              {ctx.subscription ? tSub(ctx.subscription.status) : "—"}
              {daysLeft !== null && (
                <Badge variant="secondary">{t("trialDaysLeft", { days: daysLeft, daysText: formatNumber(daysLeft, locale) })}</Badge>
              )}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardContent className="text-sm text-muted-foreground">{t("comingSoon")}</CardContent>
      </Card>
    </div>
  );
}
