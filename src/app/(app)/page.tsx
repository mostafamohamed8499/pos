import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DashboardView } from "@/features/reports/components/dashboard";
import { requireAppContext } from "@/lib/auth";
import { formatNumber } from "@/lib/format";
import { trialDaysLeft } from "@/lib/subscription";

// Owners/managers: the dashboard. Cashiers (who see no reports): who they are, where they work, the trial.
export default async function HomePage({ searchParams }: PageProps<"/">) {
  const ctx = await requireAppContext();
  if (ctx.canEdit) {
    const { store } = await searchParams;
    return <DashboardView ctx={ctx} store={typeof store === "string" ? store : null} />;
  }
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
    </div>
  );
}
