"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { CheckIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Locale } from "@/i18n/config";
import type { ActionFieldError } from "@/lib/action-result";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { cancelScheduledChange, quotePlan, scheduleDowngrade, startPayment } from "../actions";
import {
  FEATURE_KEYS,
  LIMIT_KEYS,
  type BillingOverview,
  type Interval,
  type InvoiceRow,
  type PaymentRow,
  type PlanRow,
  type Quote,
} from "../types";
import { PaymentPanel } from "./payment-panel";

type Props = { orgId: string; locale: Locale; overview: BillingOverview; payments: PaymentRow[]; invoices: InvoiceRow[] };

export function BillingView({ orgId, locale, overview, payments, invoices }: Props) {
  const t = useTranslations("billing");
  const tStatus = useTranslations("subscription");
  const router = useRouter();
  const { state, usage, plans, open_payment: open } = overview;
  const [interval, setInterval] = useState<Interval>(state.interval);
  const [selected, setSelected] = useState<string | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [problem, setProblem] = useState<{ error: string; fieldErrors?: Record<string, ActionFieldError> } | null>(null);
  const [pending, startTransition] = useTransition();
  const day = (iso: string | null | undefined) => (iso ? formatDateTime(iso, locale, { dateStyle: "medium" }) : "—");
  const egp = (p: number) => formatEgp(p, locale);
  const planName = (p: { name_ar: string; name_en: string }) => (locale === "ar" ? p.name_ar : p.name_en);
  const current = plans.find((p) => p.code === state.plan_code);
  const pendingPlan = plans.find((p) => p.code === state.pending_plan_code);
  const paused = state.status === "restricted" || state.status === "canceled";

  function choose(plan: PlanRow) {
    setSelected(plan.code);
    setQuote(null);
    setProblem(null);
    startTransition(async () => {
      const res = await quotePlan({ plan: plan.code, interval });
      if (res.ok) setQuote(res.data);
      else setProblem({ error: res.error, fieldErrors: res.fieldErrors });
    });
  }

  function pay(provider: "manual" | "mock") {
    if (!quote) return;
    startTransition(async () => {
      const res = await startPayment({ plan: quote.plan_code, interval: quote.interval, clientUuid: crypto.randomUUID(), provider });
      if (!res.ok) return void toast.error(t(`errors.${res.error}` as "errors.unexpectedError"));
      setQuote(null);
      setSelected(null);
      router.refresh();
    });
  }

  function downgrade() {
    if (!selected) return;
    startTransition(async () => {
      const res = await scheduleDowngrade({ plan: selected, interval });
      if (!res.ok) return setProblem({ error: res.error, fieldErrors: res.fieldErrors });
      toast.success(t("scheduledToast"));
      setSelected(null);
      setProblem(null);
      router.refresh();
    });
  }

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t("title")}</h1>

      {paused && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm">
          <p className="font-medium">{t("paused.owner")}</p>
          {state.admin_restricted_reason && <p>{t("paused.reason", { reason: state.admin_restricted_reason })}</p>}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardDescription>{t("currentPlan")}</CardDescription>
            <CardTitle className="flex flex-wrap items-center gap-2" data-testid="current-plan">
              {current ? planName(current) : state.plan_code} · {t(`intervals.${state.interval}`)}
              <Badge variant={paused ? "destructive" : state.status === "past_due" ? "outline" : "secondary"} data-testid="billing-status">
                {tStatus(state.status)}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {state.comp && state.comp_until ? (
              <span>{t("comp", { date: day(state.comp_until) })}</span>
            ) : state.status === "trialing" ? (
              <span>{t("trialEndsOn", { date: day(state.trial_ends_at) })}</span>
            ) : (
              <span>{t("paidUntil", { date: day(state.paid_through) })}</span>
            )}
            {state.status === "past_due" && <span className="text-amber-700">{t("restrictsOn", { date: day(state.restrict_at) })}</span>}
            {pendingPlan && state.pending_interval && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span>{t("scheduled", { plan: planName(pendingPlan), interval: t(`intervals.${state.pending_interval}`), date: day(state.paid_through) })}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => startTransition(async () => {
                    const res = await cancelScheduledChange();
                    if (!res.ok) toast.error(t(`errors.${res.error}` as "errors.unexpectedError"));
                    router.refresh();
                  })}
                >
                  {t("cancelScheduled")}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>{t("usage")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            {LIMIT_KEYS.map((k) => (
              <div key={k} className="flex justify-between gap-2">
                <span>{t(`limits.${k}`)}</span>
                <span dir="ltr">
                  {current?.limits[k] != null
                    ? t("usageOf", { used: formatNumber(usage[k], locale), max: formatNumber(current.limits[k]!, locale) })
                    : formatNumber(usage[k], locale)}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      {open && (
        <PaymentPanel orgId={orgId} locale={locale} payment={open} instructions={overview.instructions} />
      )}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{t("plans")}</h2>
          <Tabs value={interval} onValueChange={(v) => { setInterval(v as Interval); setQuote(null); setSelected(null); setProblem(null); }}>
            <TabsList>
              <TabsTrigger value="month">{t("monthly")}</TabsTrigger>
              <TabsTrigger value="year">{t("yearly")}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {plans.map((p) => {
            const isCurrent = p.code === state.plan_code && interval === state.interval;
            const price = interval === "year" ? p.price_yearly : p.price_monthly;
            return (
              <Card key={p.code} data-plan={p.code} className={selected === p.code ? "ring-2 ring-primary" : undefined}>
                <CardHeader>
                  <CardTitle>{planName(p)}</CardTitle>
                  <CardDescription dir="auto">
                    {interval === "year" ? t("perYear", { price: egp(price) }) : t("perMonth", { price: egp(price) })}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3 text-sm">
                  <ul className="flex flex-col gap-1">
                    {LIMIT_KEYS.map((k) => (
                      <li key={k} className="flex justify-between gap-2">
                        <span>{t(`limits.${k}`)}</span>
                        <span>{p.limits[k] != null ? formatNumber(p.limits[k]!, locale) : t("unlimited")}</span>
                      </li>
                    ))}
                    {FEATURE_KEYS.filter((f) => p.features[f]).map((f) => (
                      <li key={f} className="flex items-center gap-1">
                        <CheckIcon className="size-4 text-emerald-600" /> {t(`features.${f}`)}
                      </li>
                    ))}
                  </ul>
                  <Button
                    variant={isCurrent ? "outline" : "default"}
                    disabled={pending || !!open}
                    onClick={() => choose(p)}
                  >
                    {isCurrent ? (state.status === "trialing" ? t("choose") : t("renew")) : t("choose")}
                  </Button>
                </CardContent>
              </Card>
            );
          })}
        </div>

        {problem && (
          <div role="alert" className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <span>{t(`errors.${problem.error}` as "errors.unexpectedError")}</span>
            {problem.fieldErrors && (
              <ul className="list-disc ps-5">
                {Object.entries(problem.fieldErrors).map(([k, v]) =>
                  typeof v === "object" ? (
                    <li key={k}>{t("overLimit", { what: t(`limits.${k}` as "limits.max_stores"), used: v.values.used, max: v.values.max })}</li>
                  ) : null,
                )}
              </ul>
            )}
            {/* After an over-limit refusal the owner archives what's extra, then tries again from here. */}
            {(problem.error === "use_downgrade" || (problem.error === "downgrade_over_limits" && selected)) && (
              <Button className="self-start" size="sm" onClick={downgrade} disabled={pending}>
                {t("downgrade")}
              </Button>
            )}
          </div>
        )}

        {quote && (
          <Card data-testid="quote">
            <CardHeader>
              <CardTitle>{t("quote.title")}</CardTitle>
              <CardDescription>
                {quote.start_mode === "now"
                  ? t("quote.periodFromApproval")
                  : t("quote.period", { from: day(quote.period_start), to: day(quote.period_end) })}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3 text-sm">
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                {quote.kind === "upgrade" && quote.start_mode === "keep" ? (
                  <>
                    <dt>{t("quote.difference")}</dt>
                    <dd>{egp(quote.charge)}</dd>
                    <dd className="col-span-2 text-muted-foreground">
                      {t("quote.days", { left: formatNumber(quote.days_left, locale), total: formatNumber(quote.days_total, locale) })}
                    </dd>
                  </>
                ) : (
                  <>
                    <dt>{t("quote.price")}</dt>
                    <dd>{egp(quote.price)}</dd>
                  </>
                )}
                {quote.credit > 0 && (
                  <>
                    <dt>{t("quote.credit")}</dt>
                    <dd>−{egp(quote.credit)}</dd>
                  </>
                )}
                {quote.discount > 0 && (
                  <>
                    <dt>{t("quote.discount")}</dt>
                    <dd>−{egp(quote.discount)}</dd>
                  </>
                )}
                <dt>{t("quote.subtotal")}</dt>
                <dd>{egp(quote.subtotal)}</dd>
                <dt>{t("quote.vat", { rate: formatNumber(quote.vat_bp / 100, locale) })}</dt>
                <dd>{egp(quote.vat)}</dd>
                <dt className="font-semibold">{t("quote.total")}</dt>
                <dd className="font-semibold" data-testid="quote-total">{egp(quote.total)}</dd>
              </dl>
              <div className="flex flex-wrap gap-2">
                {overview.providers.includes("manual") && (
                  <Button onClick={() => pay("manual")} disabled={pending}>
                    {t("payManual")}
                  </Button>
                )}
                {overview.providers.includes("mock") && (
                  <Button variant="outline" onClick={() => pay("mock")} disabled={pending}>
                    {t("payTest")}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("history")}</CardTitle>
          </CardHeader>
          <CardContent>
            {payments.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noPayments")}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("date")}</TableHead>
                    <TableHead>{t("plan")}</TableHead>
                    <TableHead>{t("amount")}</TableHead>
                    <TableHead>{t("status")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payments.map((p) => (
                    <TableRow key={p.id} data-payment-status={p.status}>
                      <TableCell>{day(p.submitted_at ?? p.created_at)}</TableCell>
                      <TableCell>
                        {t(`kinds.${p.kind}`)} · {(locale === "ar" ? p.quote.plan_name_ar : p.quote.plan_name_en) ?? p.quote.plan_code}
                      </TableCell>
                      <TableCell>{egp(p.total)}</TableCell>
                      <TableCell className="whitespace-normal">
                        {t(`statuses.${p.status}`)}
                        {p.reject_reason && (
                          <div className="text-xs text-muted-foreground">
                            {p.reject_reason === "payment_failed" ? t("paymentFailed") : p.reject_reason}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t("invoices")}</CardTitle>
          </CardHeader>
          <CardContent>
            {invoices.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("noInvoices")}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("invoice.number")}</TableHead>
                    <TableHead>{t("date")}</TableHead>
                    <TableHead>{t("amount")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invoices.map((i) => (
                    <TableRow key={i.id}>
                      <TableCell>
                        <Link className="underline" href={`/billing/invoices/${i.id}`} dir="ltr">
                          {i.number}
                        </Link>
                      </TableCell>
                      <TableCell>{day(i.issued_at)}</TableCell>
                      <TableCell>{egp(i.total)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
