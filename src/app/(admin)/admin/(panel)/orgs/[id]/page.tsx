import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { OrgActions } from "@/features/admin/components/org-actions";
import type { PaymentRow, SubscriptionState } from "@/features/billing/types";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type Detail = {
  org: { id: string; name: string; created_at: string };
  state: SubscriptionState | null;
  mrr: number;
  usage: Record<string, number>;
  owners: Array<{ name: string | null; email: string; primary: boolean }>;
  stores: Array<{ id: string; name: string; code: string; is_active: boolean }>;
  last_sale_at: string | null;
  orders_30d: number;
  payments: PaymentRow[];
  invoices: Array<{ id: string; number: string; issued_at: string; total: number }>;
  audit: Array<{ action: string; created_at: string; new_data: Record<string, unknown> | null }>;
};

// Read-only view into one org (no shop data is editable here), plus the billing actions.
export default async function AdminOrgPage({ params }: PageProps<"/admin/orgs/[id]">) {
  await requireSuperAdmin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const t = await getTranslations("admin.orgs");
  const tStatus = await getTranslations("subscription");
  const tBilling = await getTranslations("billing");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_org_detail", { p_org_id: id });
  if (error) throw error;
  if (!data) notFound();
  const d = data as unknown as Detail;
  const day = (iso: string | null | undefined) => (iso ? formatDateTime(iso, locale, { dateStyle: "medium" }) : "—");
  const s = d.state;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold">{d.org.name}</h1>
        {s && <Badge data-testid="admin-org-status">{tStatus(s.status)}</Badge>}
        <Badge variant="outline">{t("readOnly")}</Badge>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <Card>
          <CardHeader><CardTitle>{t("plan")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {s ? (
              <>
                <span>{s.plan_code} · {tBilling(`intervals.${s.interval}`)}</span>
                <span>{t("through")}: {day(s.through)}</span>
                {s.comp && <span>{tBilling("comp", { date: day(s.comp_until) })}</span>}
                {s.discount_bp > 0 && <span>{t("discount")}: {formatNumber(s.discount_bp / 100, locale)}</span>}
                {s.admin_restricted_reason && <span>{tBilling("paused.reason", { reason: s.admin_restricted_reason })}</span>}
                <span>{t("mrr")}: {formatEgp(d.mrr, locale)}</span>
              </>
            ) : "—"}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>{t("usage")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {(["max_stores", "max_registers", "max_users"] as const).map((k) => (
              <span key={k} className="flex justify-between"><span>{tBilling(`limits.${k}`)}</span><span>{formatNumber(d.usage[k] ?? 0, locale)}</span></span>
            ))}
            <span className="flex justify-between"><span>{t("lastSale")}</span><span>{day(d.last_sale_at)}</span></span>
            <span className="flex justify-between"><span>{t("orders30")}</span><span>{formatNumber(d.orders_30d, locale)}</span></span>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>{t("owners")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {d.owners.map((o) => <span key={o.email} dir="auto">{o.name ?? "—"} · <span dir="ltr">{o.email}</span>{o.primary ? " ★" : ""}</span>)}
            <span className="mt-2 font-medium">{t("stores")}</span>
            {d.stores.map((st) => <span key={st.id}>{st.name} ({st.code}){st.is_active ? "" : " ✕"}</span>)}
          </CardContent>
        </Card>
      </div>

      {s && <OrgActions orgId={d.org.id} inTrial={s.in_trial} restricted={s.admin_restricted} comp={s.comp} />}

      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>{tBilling("history")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {d.payments.length === 0 && <span className="text-muted-foreground">{tBilling("noPayments")}</span>}
            {d.payments.map((p) => (
              <span key={p.id} className="flex justify-between gap-2">
                <span>{day(p.submitted_at ?? p.created_at)} · {tBilling(`kinds.${p.kind}`)}</span>
                <span>{formatEgp(p.total, locale)} · {tBilling(`statuses.${p.status}`)}</span>
              </span>
            ))}
            <span className="mt-2 font-medium">{tBilling("invoices")}</span>
            {d.invoices.map((i) => (
              <span key={i.id} className="flex justify-between gap-2"><span dir="ltr">{i.number}</span><span>{formatEgp(i.total, locale)}</span></span>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>{t("history")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {d.audit.map((a, i) => (
              <span key={i} className="flex justify-between gap-2">
                <span dir="ltr" className="font-mono text-xs">{a.action}</span>
                <span>{formatDateTime(a.created_at, locale)}</span>
              </span>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
