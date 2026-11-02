"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import { createClient } from "@/lib/supabase/client";
import { cancelPayment, submitReceipt } from "../actions";
import type { PaymentInstructions } from "../providers/types";
import { RECEIPTS_BUCKET, RECEIPT_MAX_BYTES, RECEIPT_TYPES, type PaymentRow } from "../types";

const EXT: Record<string, string> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png", "application/pdf": "pdf" };
type Method = "instapay" | "wallet" | "bank";

/** The open payment: instructions and the receipt form (manual), or the wait for approval / gateway. */
export function PaymentPanel({ orgId, locale, payment, instructions }: {
  orgId: string;
  locale: Locale;
  payment: PaymentRow;
  instructions: PaymentInstructions;
}) {
  const t = useTranslations("billing");
  const router = useRouter();
  const [method, setMethod] = useState<Method>("instapay");
  const [reference, setReference] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [pending, startTransition] = useTransition();
  const manual = payment.provider === "manual";
  const bank = instructions.bank ?? {};
  const hasInstructions = !!(instructions.instapay || instructions.wallet || bank.account || bank.iban);
  const note = locale === "ar" ? instructions.note_ar : instructions.note_en;

  function submit() {
    if (!file) return void toast.error(t("errors.receipt_missing"));
    if (!RECEIPT_TYPES.includes(file.type)) return void toast.error(t("errors.file_type"));
    if (file.size > RECEIPT_MAX_BYTES) return void toast.error(t("errors.file_too_large"));
    startTransition(async () => {
      const path = `${orgId}/${payment.id}/${crypto.randomUUID()}.${EXT[file.type]}`;
      const { error } = await createClient().storage.from(RECEIPTS_BUCKET).upload(path, file, { contentType: file.type, upsert: false });
      if (error) return void toast.error(t("errors.upload_failed"));
      const res = await submitReceipt({ paymentId: payment.id, method, reference, path });
      if (!res.ok) return void toast.error(t(`errors.${res.error}` as "errors.unexpectedError"));
      toast.success(t("submitted"));
      router.refresh();
    });
  }

  return (
    <Card data-testid="open-payment">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-2">
          <span>{t("openPayment")}: {formatEgp(payment.total, locale)}</span>
          <span className="text-sm font-normal text-muted-foreground" data-testid="open-payment-status">
            {payment.status === "pending" ? t("pending") : manual ? t("awaiting") : t("gatewayPending")}
          </span>
        </CardTitle>
        <CardDescription>
          {t(`kinds.${payment.kind}`)} · {(locale === "ar" ? payment.quote.plan_name_ar : payment.quote.plan_name_en) ?? payment.quote.plan_code} ·{" "}
          {t(`intervals.${payment.billing_interval}`)}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {manual && payment.status === "awaiting_receipt" && (
          <>
            <div className="flex flex-col gap-1 rounded-lg bg-muted/50 p-3">
              <h3 className="font-medium">{t("instructions")}</h3>
              {!hasInstructions && <p>{t("noInstructions")}</p>}
              {instructions.instapay && <p>{t("instapay")}: <span dir="ltr">{instructions.instapay}</span></p>}
              {instructions.wallet && <p>{t("wallet")}: <span dir="ltr">{instructions.wallet}</span></p>}
              {(bank.account || bank.iban) && (
                <div>
                  <p className="font-medium">{t("bank")}</p>
                  {bank.name && <p>{t("bankName")}: {bank.name}</p>}
                  {bank.holder && <p>{t("holder")}: {bank.holder}</p>}
                  {bank.account && <p>{t("account")}: <span dir="ltr">{bank.account}</span></p>}
                  {bank.iban && <p>{t("iban")}: <span dir="ltr">{bank.iban}</span></p>}
                </div>
              )}
              {note && <p className="whitespace-pre-line">{note}</p>}
            </div>
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <div className="flex flex-col gap-1">
                <Label htmlFor="pay-method">{t("method")}</Label>
                <Select value={method} onValueChange={(v) => setMethod(v as Method)}>
                  <SelectTrigger id="pay-method" className="h-10">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="instapay">{t("instapay")}</SelectItem>
                    <SelectItem value="wallet">{t("wallet")}</SelectItem>
                    <SelectItem value="bank">{t("bank")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="pay-reference">{t("reference")}</Label>
                <Input id="pay-reference" dir="ltr" className="h-10" value={reference} maxLength={100}
                  onChange={(e) => setReference(e.target.value)} aria-describedby="pay-reference-hint" />
                <span id="pay-reference-hint" className="text-xs text-muted-foreground">{t("referenceHint")}</span>
              </div>
              <div className="flex flex-col gap-1 sm:col-span-2">
                <Label htmlFor="pay-receipt">{t("receipt")}</Label>
                <Input id="pay-receipt" type="file" accept={RECEIPT_TYPES.join(",")}
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </div>
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button type="submit" disabled={pending || reference.trim().length < 4 || !file}>
                  {t("submit")}
                </Button>
              </div>
            </form>
          </>
        )}
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => startTransition(async () => {
              const res = await cancelPayment(payment.id);
              if (!res.ok) toast.error(t(`errors.${res.error}` as "errors.unexpectedError"));
              router.refresh();
            })}
          >
            {t("cancelPayment")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
