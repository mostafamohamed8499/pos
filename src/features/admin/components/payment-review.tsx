"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp, parseEgp } from "@/lib/money";
import type { Quote } from "@/features/billing/types";
import { approvePayment, refundPayment, rejectPayment } from "../actions";

export type AdminPayment = {
  id: string;
  org_id: string;
  org_name: string;
  kind: Quote["kind"];
  plan_code: string;
  interval: "month" | "year";
  total: number;
  subtotal: number;
  vat_amount: number;
  quote: Partial<Quote>;
  method: string | null;
  reference: string | null;
  receipt_path: string | null;
  status: string;
  provider: string;
  submitted_at: string | null;
  created_at: string;
  reject_reason: string | null;
  seen_reference: number;
  seen_receipt: number;
};

export function PaymentReview({ payment: p, receiptUrl, locale }: { payment: AdminPayment; receiptUrl: string | null; locale: Locale }) {
  const t = useTranslations("admin.payments");
  const tErr = useTranslations("admin.errors");
  const tBilling = useTranslations("billing");
  const [why, setWhy] = useState("");
  const [refund, setRefund] = useState("");
  const [note, setNote] = useState("");
  const [pending, startTransition] = useTransition();
  const egp = (n: number) => formatEgp(n, locale);
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, done: string) =>
    startTransition(async () => {
      const res = await fn();
      if (!res.ok) return void toast.error(tErr((res.error ?? "unexpectedError") as "forbidden"));
      toast.success(done);
    });

  return (
    <Card data-payment={p.id}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-2">
          <Link href={`/admin/orgs/${p.org_id}`} className="underline">{p.org_name}</Link>
          <span>{egp(p.total)}</span>
        </CardTitle>
        <CardDescription>
          {tBilling(`kinds.${p.kind}`)} · {p.plan_code} · {tBilling(`intervals.${p.interval}`)} · {tBilling(`statuses.${p.status}` as "statuses.pending")} ·{" "}
          {formatDateTime(p.submitted_at ?? p.created_at, locale)}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt>{t("quoted")}</dt>
          <dd>
            {egp(p.subtotal)} + {egp(p.vat_amount)} = {egp(p.total)}
            {p.quote.credit ? ` (${tBilling("quote.credit")}: ${egp(p.quote.credit)})` : ""}
            {p.quote.days_total ? ` · ${tBilling("quote.days", { left: formatNumber(p.quote.days_left ?? 0, locale), total: formatNumber(p.quote.days_total, locale) })}` : ""}
          </dd>
          <dt>{t("method")}</dt>
          <dd>{p.method ? tBilling(p.method as "instapay") : p.provider}</dd>
          <dt>{t("reference")}</dt>
          <dd dir="ltr" className="text-start font-mono" data-testid="payment-reference">{p.reference ?? "—"}</dd>
          <dt>{t("receipt")}</dt>
          <dd>{receiptUrl ? <a href={receiptUrl} target="_blank" rel="noreferrer" className="underline">{t("openReceipt")}</a> : "—"}</dd>
          {p.reject_reason && (
            <>
              <dt>{tBilling("reason")}</dt>
              <dd>{p.reject_reason}</dd>
            </>
          )}
        </dl>
        {(p.seen_reference > 0 || p.seen_receipt > 0) && (
          <div role="alert" className="flex flex-col gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2">
            {p.seen_reference > 0 && <span className="flex items-center gap-1"><TriangleAlertIcon className="size-4" />{t("seenReference", { count: formatNumber(p.seen_reference, locale) })}</span>}
            {p.seen_receipt > 0 && <span className="flex items-center gap-1"><TriangleAlertIcon className="size-4" />{t("seenReceipt", { count: formatNumber(p.seen_receipt, locale) })}</span>}
          </div>
        )}
        {(p.status === "pending" || p.status === "awaiting_receipt") && (
          <div className="flex flex-wrap items-end gap-2">
            {p.status === "pending" && (
              <Button disabled={pending} onClick={() => run(() => approvePayment(p.id), t("approved"))}>{t("approve")}</Button>
            )}
            <Input className="h-9 w-64" placeholder={t("rejectReason")} aria-label={t("rejectReason")} value={why} onChange={(e) => setWhy(e.target.value)} />
            <Button variant="outline" disabled={pending || why.trim().length < 3} onClick={() => run(() => rejectPayment(p.id, why), t("rejected"))}>
              {t("reject")}
            </Button>
          </div>
        )}
        {p.status === "approved" && (
          <div className="flex flex-wrap items-end gap-2">
            <Input className="h-9 w-40" dir="ltr" inputMode="decimal" placeholder={t("refundAmount")} aria-label={t("refundAmount")} value={refund} onChange={(e) => setRefund(e.target.value)} />
            <Input className="h-9 w-56" placeholder={t("refundNote")} aria-label={t("refundNote")} value={note} onChange={(e) => setNote(e.target.value)} />
            <Button
              variant="outline"
              disabled={pending || parseEgp(refund) === null}
              onClick={() => run(() => refundPayment({ paymentId: p.id, amount: parseEgp(refund) ?? 0, note }), t("refunded"))}
            >
              {t("refund")}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
