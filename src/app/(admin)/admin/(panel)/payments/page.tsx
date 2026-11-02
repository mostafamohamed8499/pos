import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { PaymentReview, type AdminPayment } from "@/features/admin/components/payment-review";
import { RECEIPTS_BUCKET } from "@/features/billing/types";
import type { Locale } from "@/i18n/config";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// The approval queue (pending by default) and every payment. Receipts open through short-lived
// signed URLs (storage policy: super admins with MFA).
export default async function AdminPaymentsPage({ searchParams }: PageProps<"/admin/payments">) {
  await requireSuperAdmin();
  const sp = await searchParams;
  const all = sp.status === "all";
  const t = await getTranslations("admin.payments");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_payments", { p_status: all ? undefined : "pending" });
  if (error) throw error;
  const rows = (data ?? []) as unknown as AdminPayment[];
  const paths = rows.map((r) => r.receipt_path).filter((p): p is string => !!p);
  const signed = paths.length
    ? (await supabase.storage.from(RECEIPTS_BUCKET).createSignedUrls(paths, 600)).data ?? []
    : [];
  const urls = new Map(signed.map((s) => [s.path, s.signedUrl]));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2 text-sm">
        <Link href="/admin/payments" className={all ? "underline" : "font-semibold"}>{t("queue")}</Link>
        <Link href="/admin/payments?status=all" className={all ? "font-semibold" : "underline"}>{t("all")}</Link>
      </div>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{t("empty")}</p>}
      {rows.map((r) => (
        <PaymentReview key={r.id} payment={r} receiptUrl={r.receipt_path ? urls.get(r.receipt_path) ?? null : null} locale={locale} />
      ))}
    </div>
  );
}
