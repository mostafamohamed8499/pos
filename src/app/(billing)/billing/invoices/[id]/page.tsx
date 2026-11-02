import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { InvoicePrintButton } from "@/features/billing/components/invoice-print-button";
import type { Locale } from "@/i18n/config";
import { requireAppContext } from "@/lib/auth";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { createClient } from "@/lib/supabase/server";

type Snapshot = {
  seller?: { name_ar?: string; name_en?: string; address?: string; tax_id?: string };
  buyer?: { name?: string };
  plan_name_ar?: string;
  plan_name_en?: string;
  interval?: "month" | "year";
  period_start?: string;
  period_end?: string;
  charge?: number;
  discount?: number;
  vat_bp?: number;
  method?: string | null;
  reference?: string | null;
};

// A4 print view of an invoice (browser "Save as PDF"), from the snapshot frozen at approval.
export default async function InvoicePage({ params }: PageProps<"/billing/invoices/[id]">) {
  const { id } = await params;
  const ctx = await requireAppContext();
  const t = await getTranslations("billing");
  const locale = (await getLocale()) as Locale;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const supabase = await createClient();
  const { data: inv } = await supabase
    .from("billing_invoices")
    .select("id, number, issued_at, snapshot, subtotal, vat_amount, total")
    .eq("id", id)
    .eq("org_id", ctx.org.id)
    .maybeSingle();
  if (!inv) notFound();
  const s = inv.snapshot as Snapshot;
  const day = (iso?: string) => (iso ? formatDateTime(iso, locale, { dateStyle: "medium" }) : "—");
  const egp = (p: number) => formatEgp(p, locale);
  const sellerName = (locale === "ar" ? s.seller?.name_ar : s.seller?.name_en) || s.seller?.name_en || s.seller?.name_ar;
  const methodLabel = s.method ? t(s.method as "instapay") : null;

  return (
    <div data-report-print className="mx-auto flex max-w-3xl flex-col gap-6 rounded-xl border bg-background p-6 print:border-0 print:p-0">
      <div data-print="hide" className="flex flex-wrap justify-between gap-2">
        <Link href="/billing" className="text-sm underline">{t("invoice.back")}</Link>
        <InvoicePrintButton label={t("invoice.print")} />
      </div>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">{t("invoice.title")}</h1>
          <p className="text-sm">
            {t("invoice.number")}: <span dir="ltr" data-testid="invoice-number">{inv.number}</span>
          </p>
          <p className="text-sm">{t("invoice.issued")}: {day(inv.issued_at)}</p>
        </div>
        <div className="text-sm">
          <p className="font-medium">{t("invoice.seller")}</p>
          {sellerName && <p>{sellerName}</p>}
          {s.seller?.address && <p>{s.seller.address}</p>}
          {s.seller?.tax_id && <p>{t("invoice.taxId")}: <span dir="ltr">{s.seller.tax_id}</span></p>}
        </div>
      </header>
      <div className="text-sm">
        <p className="font-medium">{t("invoice.buyer")}</p>
        <p>{s.buyer?.name}</p>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className="py-2 text-start">{t("invoice.description")}</th>
            <th className="py-2 text-end">{t("amount")}</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-b">
            <td className="py-2">
              {t("invoice.line", {
                plan: (locale === "ar" ? s.plan_name_ar : s.plan_name_en) ?? "",
                interval: s.interval ? t(`intervals.${s.interval}`) : "",
                from: day(s.period_start),
                to: day(s.period_end),
              })}
            </td>
            <td className="py-2 text-end">{egp(s.charge ?? inv.subtotal)}</td>
          </tr>
          {!!s.discount && (
            <tr className="border-b">
              <td className="py-2">{t("quote.discount")}</td>
              <td className="py-2 text-end">−{egp(s.discount)}</td>
            </tr>
          )}
        </tbody>
        <tfoot>
          <tr>
            <td className="py-1">{t("quote.subtotal")}</td>
            <td className="py-1 text-end">{egp(inv.subtotal)}</td>
          </tr>
          <tr>
            <td className="py-1">{t("quote.vat", { rate: formatNumber((s.vat_bp ?? 0) / 100, locale) })}</td>
            <td className="py-1 text-end">{egp(inv.vat_amount)}</td>
          </tr>
          <tr className="font-semibold">
            <td className="py-1">{t("quote.total")}</td>
            <td className="py-1 text-end" data-testid="invoice-total">{egp(inv.total)}</td>
          </tr>
        </tfoot>
      </table>
      {methodLabel && s.reference && <p className="text-sm">{t("invoice.paidBy", { method: methodLabel, reference: s.reference })}</p>}
    </div>
  );
}
