import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type Overview = {
  mrr: number;
  orgs: number;
  pending_payments: number;
  by_status: Record<string, number>;
  trials_ending: Array<{ org_id: string; name: string; trial_ends_at: string }>;
};

export default async function AdminOverviewPage() {
  await requireSuperAdmin();
  const t = await getTranslations("admin.overview");
  const tStatus = await getTranslations("subscription");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_overview");
  if (error) throw error;
  const o = data as unknown as Overview;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardHeader>
            <CardDescription>{t("mrr")}</CardDescription>
            <CardTitle data-testid="admin-mrr">{formatEgp(o.mrr, locale)}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>{t("orgs")}</CardDescription>
            <CardTitle>{formatNumber(o.orgs, locale)}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>{t("pending")}</CardDescription>
            <CardTitle>
              <Link href="/admin/payments" className="underline">{formatNumber(o.pending_payments, locale)}</Link>
            </CardTitle>
          </CardHeader>
        </Card>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("byStatus")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {Object.entries(o.by_status).map(([k, n]) => (
              <Link key={k} href={`/admin/orgs?status=${k}`} className="flex justify-between hover:underline">
                <span>{tStatus(k as "active")}</span>
                <span>{formatNumber(n, locale)}</span>
              </Link>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t("trialsEnding")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {o.trials_ending.length === 0 && <span className="text-muted-foreground">{t("none")}</span>}
            {o.trials_ending.map((r) => (
              <Link key={r.org_id} href={`/admin/orgs/${r.org_id}`} className="flex justify-between gap-2 hover:underline">
                <span className="truncate">{r.name}</span>
                <span>{formatDateTime(r.trial_ends_at, locale, { dateStyle: "medium" })}</span>
              </Link>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
