import { redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { BillingView } from "@/features/billing/components/billing-view";
import { mockEnabled } from "@/features/billing/providers";
import type { BillingOverview, InvoiceRow, PaymentRow } from "@/features/billing/types";
import type { Locale } from "@/i18n/config";
import { requireAppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// Owner: plan, status, usage, plan changes with a live quote, the open payment (instructions +
// receipt), payment history and invoices.
export default async function BillingPage() {
  const ctx = await requireAppContext();
  // Pages render alongside their layout: check here too before the owner-only RPC.
  if (ctx.role !== "owner" || ctx.isDevice) redirect("/");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const [overview, payments, invoices] = await Promise.all([
    supabase.rpc("billing_overview", { p_org_id: ctx.org.id }),
    supabase
      .from("billing_payments")
      .select("id, kind, billing_interval, quote, subtotal, vat_amount, total, provider, method, reference, status, reject_reason, quote_expires_at, submitted_at, created_at")
      .eq("org_id", ctx.org.id)
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("billing_invoices")
      .select("id, number, issued_at, total, payment_id")
      .eq("org_id", ctx.org.id)
      .order("issued_at", { ascending: false })
      .limit(50),
  ]);
  if (overview.error) throw overview.error;
  const o = overview.data as unknown as BillingOverview;
  const providers = o.providers.filter((p) => p === "manual" || (p === "mock" && mockEnabled()));

  return (
    <BillingView
      orgId={ctx.org.id}
      locale={locale}
      overview={{ ...o, providers }}
      payments={(payments.data ?? []) as unknown as PaymentRow[]}
      invoices={(invoices.data ?? []) as InvoiceRow[]}
    />
  );
}
