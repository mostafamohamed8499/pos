import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { CircleAlertIcon, PauseCircleIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Locale } from "@/i18n/config";
import type { AppContext } from "@/lib/auth";
import { daysUntil } from "@/lib/billing";
import { formatDateTime } from "@/lib/format";

/** Trial ending within 3 days, or past due (grace): a strip under the header. Selling keeps working. */
export async function BillingBanner({ ctx }: { ctx: AppContext }) {
  const s = ctx.subscription;
  if (!s) return null;
  const t = await getTranslations("billing.banner");
  const locale = (await getLocale()) as Locale;
  const day = (iso: string) => formatDateTime(iso, locale, { dateStyle: "medium" });

  let text: string | null = null;
  if (s.status === "trialing" && s.trialEndsAt && daysUntil(s.trialEndsAt) <= 3) {
    text = t("trialEnding", { date: day(s.trialEndsAt) });
  } else if (s.status === "past_due" && s.restrictAt) {
    text = t("pastDue", { date: day(s.restrictAt) });
  }
  if (!text) return null;
  const owner = ctx.role === "owner";
  return (
    <div
      role="status"
      data-print="hide"
      className="flex flex-wrap items-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm sm:px-4"
    >
      <CircleAlertIcon className="size-4 shrink-0 text-amber-600" />
      <span className="min-w-0 flex-1">
        {text} {!owner && t("askOwner")}
      </span>
      {owner && (
        <Button asChild size="sm" variant="outline">
          <Link href="/billing">{t("pay")}</Link>
        </Button>
      )}
    </div>
  );
}

/** What members other than the owner see while the subscription is paused. */
export async function PausedNotice({ ctx }: { ctx: AppContext }) {
  const t = await getTranslations("billing.paused");
  return (
    <div className="mx-auto mt-8 flex max-w-lg flex-col items-center gap-3 rounded-xl border p-6 text-center">
      <PauseCircleIcon className="size-10 text-muted-foreground" />
      <h1 className="text-xl font-semibold">{t("title")}</h1>
      <p className="text-muted-foreground">{ctx.role === "owner" ? t("owner") : t("member")}</p>
    </div>
  );
}
