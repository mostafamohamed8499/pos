"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { BanknoteIcon, CreditCardIcon, Loader2Icon, SmartphoneIcon, WalletIcon, XIcon, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { formatEgp, parseEgp } from "@/lib/money";
import { cn } from "@/lib/utils";
import { addTender, changeDue, MAX_CASH_OVER, remainingDue, PAYMENT_METHODS, type PaymentMethod, type TenderLine } from "../payments";
import { Keypad } from "./keypad";

const ICONS: Record<PaymentMethod, LucideIcon> = {
  cash: BanknoteIcon,
  card: CreditCardIcon,
  instapay: SmartphoneIcon,
  wallet: WalletIcon,
};

/** Quick cash amounts above what's due: the next round 5, 10, 50, 100, 200 EGP notes. */
export function quickCash(due: number): number[] {
  const out = new Set<number>([due]);
  for (const note of [500, 1000, 5000, 10000, 20000]) {
    const v = Math.ceil(due / note) * note;
    if (v > due) out.add(v);
  }
  return [...out].sort((a, b) => a - b).slice(0, 4);
}

export function PaymentDialog({
  open,
  total,
  submitting,
  onClose,
  onComplete,
}: {
  open: boolean;
  total: number;
  submitting: boolean;
  onClose: () => void;
  /** Resolves when the sale is done or refused; the dialog keeps its tenders for a retry. */
  onComplete: (payments: TenderLine[]) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !submitting && onClose()}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-xl" showCloseButton={!submitting}>
        {open && <PaymentForm total={total} submitting={submitting} onComplete={onComplete} />}
      </DialogContent>
    </Dialog>
  );
}

function PaymentForm({
  total,
  submitting,
  onComplete,
}: {
  total: number;
  submitting: boolean;
  onComplete: (payments: TenderLine[]) => void;
}) {
  const t = useTranslations("pos.payment");
  const tMethods = useTranslations("pos.methods");
  const locale = useLocale() as Locale;
  const [payments, setPayments] = useState<TenderLine[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const due = remainingDue(total, payments);
  const [text, setText] = useState(() => (total > 0 ? (total / 100).toFixed(2) : ""));
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const entered = parseEgp(text);
  const change = changeDue(payments);
  const done = due === 0;

  /** Why addTender refused an amount. */
  const refusal = (amount: number) => (method !== "cash" ? "overDue" : amount > due + MAX_CASH_OVER ? "tooMuch" : "amount");

  function add(amount = entered) {
    if (amount === null) return setError("amount");
    const next = addTender(total, payments, method, amount, crypto.randomUUID(), reference);
    if (!next) return setError(refusal(amount));
    setError(null);
    setPayments(next);
    setReference("");
    const left = remainingDue(total, next);
    setText(left > 0 ? (left / 100).toFixed(2) : "");
    if (left > 0 && method !== "cash") setMethod("cash");
  }

  function selectMethod(m: PaymentMethod) {
    setMethod(m);
    setError(null);
    // Non-cash pays exactly what's left by default.
    if (m !== "cash" && due > 0) setText((due / 100).toFixed(2));
  }

  function complete() {
    if (submitting) return;
    if (done) return onComplete(payments);
    // Enter with an amount typed and nothing else to add: take it and finish if it covers the rest.
    if (entered === null) return setError("amount");
    const next = addTender(total, payments, method, entered, crypto.randomUUID(), reference);
    if (!next) return setError(refusal(entered));
    setPayments(next);
    setError(null);
    if (remainingDue(total, next) === 0) onComplete(next);
    else setText((remainingDue(total, next) / 100).toFixed(2));
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        complete();
      }}
    >
      <DialogHeader>
        <DialogTitle className="flex items-baseline justify-between gap-4">
          <span>{t("total", { amount: formatEgp(total, locale) })}</span>
        </DialogTitle>
        <DialogDescription className={cn("text-base", done ? "text-emerald-700 dark:text-emerald-400" : "")}>
          {done ? t("paid") : t("remaining", { amount: formatEgp(due, locale) })}
        </DialogDescription>
      </DialogHeader>

      {!done && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label={t("method")}>
            {PAYMENT_METHODS.map((m) => {
              const Icon = ICONS[m];
              return (
                <Button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={method === m}
                  variant={method === m ? "default" : "outline"}
                  className="h-14 flex-col gap-1"
                  onClick={() => selectMethod(m)}
                >
                  <Icon className="size-5" />
                  {tMethods(m)}
                </Button>
              );
            })}
          </div>

          <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
            <div className="flex flex-col gap-2">
              <Input
                autoFocus
                inputMode="decimal"
                dir="ltr"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setError(null);
                }}
                aria-label={t("amount")}
                aria-invalid={!!error}
                className="h-14 text-center text-3xl"
              />
              {method === "cash" ? (
                <div className="grid grid-cols-4 gap-2">
                  {quickCash(due).map((v) => (
                    <Button key={v} type="button" variant="secondary" className="h-11" onClick={() => add(v)}>
                      {v === due ? t("exact") : formatNumber(v / 100, locale, { maximumFractionDigits: 2 })}
                    </Button>
                  ))}
                </div>
              ) : (
                <Input
                  value={reference}
                  onChange={(e) => setReference(e.target.value.slice(0, 100))}
                  placeholder={t("reference")}
                  aria-label={t("reference")}
                  dir="ltr"
                  className="h-11"
                />
              )}
              <Button type="button" variant="outline" className="h-11" onClick={() => add()}>
                {t("addPayment")}
              </Button>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {t(`errors.${error}` as "errors.amount")}
                </p>
              )}
            </div>
            <Keypad value={text} onChange={(v) => setText(v)} className="sm:w-56" />
          </div>
        </>
      )}

      {payments.length > 0 && (
        <ul className="flex flex-col divide-y rounded-lg border" aria-label={t("payments")}>
          {payments.map((p, i) => (
            <li key={p.clientUuid} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="font-medium">{tMethods(p.method)}</span>
              <span className="flex-1 text-muted-foreground">
                {p.tendered !== null && p.tendered !== p.amount && t("tendered", { amount: formatEgp(p.tendered, locale) })}
                {p.reference && <span dir="ltr"> {p.reference}</span>}
              </span>
              <span className="font-semibold">{formatEgp(p.amount, locale)}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={submitting}
                aria-label={t("removePayment")}
                onClick={() => {
                  const next = payments.filter((_, j) => j !== i);
                  setPayments(next);
                  setText((remainingDue(total, next) / 100).toFixed(2));
                }}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {change > 0 && (
        <div className="flex items-center justify-between rounded-lg bg-amber-100 px-4 py-3 text-lg font-semibold text-amber-950 dark:bg-amber-950 dark:text-amber-100">
          <span>{t("change")}</span>
          <span>{formatEgp(change, locale)}</span>
        </div>
      )}

      <Button type="submit" size="lg" className="h-14 text-lg" disabled={submitting || (!done && entered === null)}>
        {submitting && <Loader2Icon className="animate-spin" />}
        {done || total === 0 ? t("complete") : t("payAndComplete")}
        <kbd className="ms-2 hidden rounded border border-current/30 px-1.5 text-xs font-normal opacity-70 [@media(pointer:fine)]:inline">
          Enter
        </kbd>
      </Button>
    </form>
  );
}
