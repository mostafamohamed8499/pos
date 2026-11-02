import "server-only";
import { escapeHtml, type Email } from "@/lib/email";
import { layout } from "@/features/staff/emails";

// Bilingual billing emails (Arabic first). Amounts are plain "684.00" with Western digits and dates
// are ISO days, so no locale formatting is needed in a mail client.

export const BILLING_EMAIL_KINDS = [
  "trial_ending",
  "payment_received",
  "payment_pending_admin",
  "payment_approved",
  "payment_rejected",
  "renewal_due",
  "grace_ending",
  "restricted",
] as const;
export type BillingEmailKind = (typeof BILLING_EMAIL_KINDS)[number];

export type BillingEmailData = {
  at?: string;
  total?: number;
  plan_code?: string;
  invoice_id?: string;
  invoice_number?: string;
  period_end?: string;
  reason?: string | null;
};

const egp = (piasters: number | undefined) => ((piasters ?? 0) / 100).toFixed(2);
const day = (iso: string | undefined) => (iso ?? "").slice(0, 10);

export function isBillingEmailKind(kind: string): kind is BillingEmailKind {
  return (BILLING_EMAIL_KINDS as readonly string[]).includes(kind);
}

export function billingEmail(p: { to: string; orgName: string; kind: BillingEmailKind; data: BillingEmailData; siteUrl: string }): Email {
  const d = p.data;
  const billing = { href: `${p.siteUrl}/billing`, ar: "صفحة الاشتراك", en: "Billing page" };
  const amount = { ar: `${egp(d.total)} ج.م`, en: `EGP ${egp(d.total)}` };
  const failed = d.reason === "payment_failed";
  const reason = failed ? { ar: "لم تكتمل عملية الدفع.", en: "The payment did not go through." } : { ar: d.reason ?? "", en: d.reason ?? "" };

  const m: Record<BillingEmailKind, { subject: [string, string]; ar: string[]; en: string[]; link?: { href: string; ar: string; en: string } }> = {
    trial_ending: {
      subject: ["الفترة التجريبية تنتهي قريبًا", "Your trial ends soon"],
      ar: [`تنتهي الفترة التجريبية لـ ${p.orgName} في ${day(d.at)}.`, "اختر باقة وادفع لتستمر بلا انقطاع."],
      en: [`The trial of ${p.orgName} ends on ${day(d.at)}.`, "Pick a plan and pay to keep going without interruption."],
      link: billing,
    },
    payment_received: {
      subject: ["استلمنا إيصال الدفع", "We received your payment receipt"],
      ar: [`استلمنا إيصال دفع ${amount.ar} لـ ${p.orgName}.`, "سنراجعه ونفعّل الاشتراك بعد الموافقة."],
      en: [`We received a payment receipt of ${amount.en} for ${p.orgName}.`, "We'll review it and activate the subscription once approved."],
      link: billing,
    },
    payment_pending_admin: {
      subject: [`دفعة بانتظار المراجعة: ${p.orgName}`, `Payment awaiting review: ${p.orgName}`],
      ar: [`${p.orgName} أرسل إيصال دفع ${amount.ar} (${d.plan_code ?? ""}).`],
      en: [`${p.orgName} sent a payment receipt of ${amount.en} (${d.plan_code ?? ""}).`],
      link: { href: `${p.siteUrl}/admin/payments`, ar: "قائمة المراجعة", en: "Review queue" },
    },
    payment_approved: {
      subject: ["تم تفعيل اشتراكك", "Your payment was approved"],
      ar: [`تمت الموافقة على دفعة ${amount.ar} لـ ${p.orgName}. الاشتراك ساري حتى ${day(d.period_end)}.`, `رقم الفاتورة: ${d.invoice_number ?? ""}`],
      en: [`Your payment of ${amount.en} for ${p.orgName} was approved. Paid until ${day(d.period_end)}.`, `Invoice number: ${d.invoice_number ?? ""}`],
      link: d.invoice_id ? { href: `${p.siteUrl}/billing/invoices/${d.invoice_id}`, ar: "عرض الفاتورة", en: "View the invoice" } : billing,
    },
    payment_rejected: {
      subject: ["لم تتم الموافقة على الدفعة", "Your payment was not approved"],
      ar: [`لم تتم الموافقة على دفعة ${amount.ar} لـ ${p.orgName}.`, `السبب: ${reason.ar}`],
      en: [`Your payment of ${amount.en} for ${p.orgName} was not approved.`, `Reason: ${reason.en}`],
      link: billing,
    },
    renewal_due: {
      subject: ["موعد تجديد الاشتراك", "Your subscription renews soon"],
      ar: [`ينتهي اشتراك ${p.orgName} في ${day(d.at)}.`, "ادفع التجديد لتستمر بلا انقطاع."],
      en: [`The subscription of ${p.orgName} ends on ${day(d.at)}.`, "Pay the renewal to keep going without interruption."],
      link: billing,
    },
    grace_ending: {
      subject: ["مهلة السداد تنتهي قريبًا", "Your grace period ends soon"],
      ar: [`تنتهي مهلة السداد لـ ${p.orgName} في ${day(d.at)}.`, "بعدها تتوقف المبيعات الجديدة على الكاشير حتى السداد."],
      en: [`The grace period of ${p.orgName} ends on ${day(d.at)}.`, "After that, the tills stop new sales until you pay."],
      link: billing,
    },
    restricted: {
      subject: ["تم إيقاف الاشتراك مؤقتًا", "Your subscription is paused"],
      ar: [`تم إيقاف ${p.orgName} مؤقتًا منذ ${day(d.at)}.`, "بياناتك محفوظة. ادفع لاستئناف البيع.", ...(d.reason ? [`السبب: ${d.reason}`] : [])],
      en: [`${p.orgName} is paused since ${day(d.at)}.`, "Your data is kept. Pay to resume selling.", ...(d.reason ? [`Reason: ${d.reason}`] : [])],
      link: billing,
    },
  };
  const e = m[p.kind];
  return {
    to: p.to,
    subject: `${e.subject[0]} / ${e.subject[1]}`,
    text: [...e.ar, ...e.en, ...(e.link ? [e.link.href] : [])].join("\n\n"),
    html: layout(e.ar.map(escapeHtml), e.en.map(escapeHtml), e.link),
  };
}
