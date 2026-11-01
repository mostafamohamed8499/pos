import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { VarianceApproval } from "@/features/controls/components/variance-approval";
import { memberNames } from "@/features/controls/queries";
import type { Locale } from "@/i18n/config";
import { requireEditor } from "@/lib/auth";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { createClient } from "@/lib/supabase/server";

type Totals = {
  opening_cash: number; cash_sales: number; cash_refunds: number; pay_ins: number; pay_outs: number; expenses: number;
  expected_cash: number; sales_by_method: Record<string, number>; refunds_by_method: Record<string, number>;
  sales_count: number; sales_total: number; discount_total: number; returns_count: number; returns_total: number;
};
type Report = {
  shift: { id: string; store_id: string; status: string; z_number: string | null; opened_at: string; closed_at: string | null; counted_cash: number | null;
    cash_difference: number | null; variance_status: string | null; counted_breakdown: Record<string, number> | null;
    terminal_totals: Record<string, number> | null; cashier_member_id: string | null; closed_offline: boolean };
  cashier_name: string | null;
  totals: Totals;
  events: Record<string, number>;
  movements: Array<{ id: string; kind: string; amount: number; reason: string; photo_path: string | null; created_at: string }>;
};

// The server's Z data of a shift (the till printed its own; this one counts every device's rows).
export default async function ShiftPage({ params }: PageProps<"/shifts/[id]">) {
  const ctx = await requireEditor();
  const { id } = await params;
  const t = await getTranslations("shifts");
  const tPay = await getTranslations("pos.methods");
  const tCash = await getTranslations("pos.cash");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("shift_report", { p_shift_id: id });
  if (error || !data) notFound();
  const r = data as unknown as Report;
  const s = r.shift;
  const tt = r.totals;

  const [approversRes, names, photos] = await Promise.all([
    s.variance_status === "pending" ? supabase.rpc("pos_approvers", { p_store_id: s.store_id }) : Promise.resolve({ data: [] }),
    memberNames(ctx),
    Promise.all(
      r.movements.filter((m) => m.photo_path).map(async (m) => {
        const signed = await supabase.storage.from("cash-receipts").createSignedUrl(m.photo_path!, 600);
        return [m.id, signed.data?.signedUrl ?? null] as const;
      }),
    ),
  ]);
  const photoUrl = new Map(photos);
  const approvers = (approversRes.data ?? []).map((a: { member_id: string; full_name: string | null; role: string }) => ({
    id: a.member_id,
    name: a.full_name ?? names.get(a.member_id)?.name ?? a.role,
  }));
  const row = (label: string, value: number, sign = "") => (
    <div className="flex justify-between gap-2">
      <span>{label}</span>
      <span dir="ltr">{sign}{formatEgp(value, locale)}</span>
    </div>
  );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("shiftTitle", { name: r.cashier_name ?? "—" })}</h1>
        <p className="text-muted-foreground">
          {formatDateTime(s.opened_at, locale, { dateStyle: "medium", timeStyle: "short" })}
          {s.closed_at && ` → ${formatDateTime(s.closed_at, locale, { dateStyle: "medium", timeStyle: "short" })}`}
          {s.closed_offline && ` · ${t("closedOffline")}`}
          {s.z_number && <span dir="ltr"> · {s.z_number}</span>}
        </p>
      </div>

      {s.variance_status === "pending" && (
        <Card className="border-destructive">
          <CardHeader>
            <CardTitle>{t("pendingTitle", { amount: formatEgp(s.cash_difference ?? 0, locale) })}</CardTitle>
          </CardHeader>
          <CardContent>
            <VarianceApproval shiftId={s.id} approvers={approvers} />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t("drawer")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1 text-sm">
          {row(t("opening"), tt.opening_cash)}
          {row(t("cashSales"), tt.cash_sales, "+")}
          {row(t("cashRefunds"), tt.cash_refunds, "−")}
          {row(t("payIns"), tt.pay_ins, "+")}
          {row(t("payOuts"), tt.pay_outs + tt.expenses, "−")}
          <div className="flex justify-between gap-2 font-semibold">
            <span>{t("expected")}</span>
            <span>{formatEgp(tt.expected_cash, locale)}</span>
          </div>
          {s.counted_cash !== null && (
            <>
              {row(t("counted"), s.counted_cash)}
              <div className="flex justify-between gap-2 font-semibold">
                <span>{t("variance")}</span>
                <span dir="ltr" className={(s.cash_difference ?? 0) < 0 ? "text-destructive" : ""}>
                  {formatEgp(s.cash_difference ?? 0, locale)}
                  {s.variance_status === "approved" && <Badge variant="outline" className="ms-2">{t("approvedBadge")}</Badge>}
                </span>
              </div>
            </>
          )}
          {s.counted_breakdown && (
            <p className="mt-2 text-muted-foreground">
              {Object.entries(s.counted_breakdown)
                .sort(([a], [b]) => Number(b) - Number(a))
                .map(([d, n]) => `${formatNumber(Number(d) / 100, locale, { maximumFractionDigits: 2 })} × ${formatNumber(n, locale)}`)
                .join(" · ")}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("tenders")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1 text-sm">
          <div className="grid grid-cols-3 gap-2 font-medium">
            <span />
            <span>{t("system")}</span>
            <span>{t("terminal")}</span>
          </div>
          {Object.keys(tt.sales_by_method).filter((m) => m !== "cash" && m !== "exchange").map((m) => (
            <div key={m} className="grid grid-cols-3 gap-2">
              <span>{tPay(m as "cash")}</span>
              <span>{formatEgp((tt.sales_by_method[m] ?? 0) - (tt.refunds_by_method[m] ?? 0), locale)}</span>
              <span>{s.terminal_totals?.[m] !== undefined ? formatEgp(s.terminal_totals[m], locale) : "—"}</span>
            </div>
          ))}
          <p className="mt-2 text-muted-foreground">
            {t("summary", {
              sales: formatNumber(tt.sales_count, locale), salesTotal: formatEgp(tt.sales_total, locale),
              returns: formatNumber(tt.returns_count, locale), returnsTotal: formatEgp(tt.returns_total, locale),
              voids: formatNumber((r.events.void_line ?? 0) + (r.events.void_cart ?? 0), locale),
              noSale: formatNumber(r.events.no_sale ?? 0, locale),
            })}
          </p>
        </CardContent>
      </Card>

      {r.movements.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t("movements")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y text-sm">
              {r.movements.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="font-medium">{tCash(`kinds.${m.kind}` as "kinds.pay_in")}</span>
                  <span>{formatEgp(m.amount, locale)}</span>
                  <span className="flex-1 text-muted-foreground">{m.reason}</span>
                  {photoUrl.get(m.id) && (
                    <a href={photoUrl.get(m.id)!} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                      {t("photo")}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
