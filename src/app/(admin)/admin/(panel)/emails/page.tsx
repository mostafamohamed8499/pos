import { getLocale, getTranslations } from "next-intl/server";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmailRetryButton } from "@/features/admin/components/email-retry-button";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type FailedEmail = {
  id: string;
  org_name: string;
  kind: string;
  to_email: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  next_attempt_at: string;
  dead: boolean;
};

// Emails the outbox could not deliver yet (retried by /api/email/cron with backoff), with a manual retry.
export default async function AdminEmailsPage() {
  await requireSuperAdmin();
  const t = await getTranslations("admin.emails");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_failed_emails");
  if (error) throw error;
  const rows = (data ?? []) as unknown as FailedEmail[];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("intro")}</CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("none")}</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-muted-foreground">
              <tr className="text-start">
                <th className="p-2 text-start">{t("org")}</th>
                <th className="p-2 text-start">{t("kind")}</th>
                <th className="p-2 text-start">{t("to")}</th>
                <th className="p-2 text-start">{t("attempts")}</th>
                <th className="p-2 text-start">{t("error")}</th>
                <th className="p-2 text-start">{t("next")}</th>
                <th className="p-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t" data-testid="failed-email">
                  <td className="p-2">{r.org_name}</td>
                  <td className="p-2" dir="ltr">{r.kind}</td>
                  <td className="p-2" dir="ltr">{r.to_email}</td>
                  <td className="p-2">{formatNumber(r.attempts, locale)}</td>
                  <td className="p-2 max-w-48 truncate" dir="ltr">{r.last_error}</td>
                  <td className="p-2">
                    {r.dead ? t("dead") : formatDateTime(r.next_attempt_at, locale, { dateStyle: "short", timeStyle: "short" })}
                  </td>
                  <td className="p-2 text-end"><EmailRetryButton id={r.id} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
