import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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

  const daysLeft =
    ctx.subscription?.status === "trialing" && ctx.subscription.trialEndsAt
      ? trialDaysLeft(ctx.subscription.trialEndsAt)
      : null;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">
        {t("welcome", { name: ctx.user.fullName ?? ctx.user.email ?? "" })}
      </h1>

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
