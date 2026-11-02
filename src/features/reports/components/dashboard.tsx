import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ChevronLeftIcon, CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FilterSelect } from "@/components/data/filter-select";
import { registerHealth } from "@/features/sync/queries";
import type { Locale } from "@/i18n/config";
import type { AppContext } from "@/lib/auth";
import { averageTicket, cairoHour, grossProfit, netSales } from "@/lib/business-day";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatWeight } from "@/lib/weight";
import { completenessWarnings } from "../completeness";
import { completeness, rpc } from "../queries";
import { DashboardKpi } from "./dashboard-kpi";
import { HourlyChart } from "./hourly-chart";

type Sums = { orders: number; total: number; tax_total: number; discount_total: number; cost: number; cost_missing_lines: number;
  returns: number; refund_total: number; refund_tax: number; returned_cost: number };
type Dashboard = {
  /** Local "HH:MM" the comparison runs to (same moment of each business day). */
  compared_at: string;
  stores: Array<{ id: string; name: string; today: string; cutoff: number }>;
  kpis: Record<"today" | "yesterday" | "last_week" | "yesterday_full", Sums>;
  hourly: Array<{ hour: number; today: number; yesterday: number; today_orders: number }>;
  by_store: Array<Sums & { store_id: string; name: string }>;
  low_stock: { count: number; top: Array<{ store_name: string; variant_id: string; sell_by: "unit" | "weight"; on_hand: number;
    low_stock_threshold: number; name_ar: string; name_en: string }> };
};

/** Owners/managers: today so far against yesterday and last week, by hour and by branch; stock and tills to watch. */
export async function DashboardView({ ctx, store }: { ctx: AppContext; store: string | null }) {
  const t = await getTranslations("dashboard");
  const tSync = await getTranslations("syncIssues");
  const locale = (await getLocale()) as Locale;
  const scope = store && ctx.stores.some((s) => s.id === store) ? store : null;
  const [data, health, gaps] = await Promise.all([
    rpc<Dashboard>("report_dashboard", { p_org_id: ctx.org.id, p_store_id: scope }),
    registerHealth(ctx),
    completeness({ orgId: ctx.org.id, store: scope }),
  ]);
  const fmt = {
    number: (n: number) => formatNumber(n, locale), dateTime: (iso: string) => formatDateTime(iso, locale),
    list: (items: string[]) => items.join(locale === "ar" ? "، " : ", "),
  };
  const warnings = await completenessWarnings(gaps, fmt);
  const egp = (v: number) => formatEgp(v, locale);
  const k = data.kpis;
  const profit = (s: Sums) => grossProfit(s);
  const cutoff = Math.min(...data.stores.map((s) => s.cutoff));
  const currentHour = cairoHour(new Date());
  const registers = health.filter((r) => !scope || r.storeId === scope);
  // Branches with different cutoffs may be on different business days: name the day only when they agree.
  const days = [...new Set(data.stores.map((s) => s.today))];
  const watch = registers.filter((r) => r.stale || r.pendingCount > 0);

  const kpi = (label: string, pick: (s: Sums) => number | null, kind: "egp" | "count", inverse?: boolean) => (
    <DashboardKpi label={label} kind={kind} inverse={inverse}
      today={pick(k.today)} yesterday={pick(k.yesterday)} lastWeek={pick(k.last_week)} />
  );

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">
            {days.length === 1 ? t("subtitle", { day: formatDateTime(`${days[0]}T12:00:00Z`, locale, { dateStyle: "full", timeZone: "UTC" }) }) : t("subtitleMixed")}
          </p>
        </div>
        {ctx.stores.length > 1 && (
          <FilterSelect param="store" label={t("store")}
            options={[{ value: null, label: t("allStores") }, ...ctx.stores.map((s) => ({ value: s.id, label: s.name }))]} />
        )}
        <Link href="/reports" className="inline-flex items-center gap-1 text-sm underline-offset-4 hover:underline">
          {t("allReports")} <ChevronLeftIcon className="size-4 ltr:-scale-x-100" />
        </Link>
      </div>

      {warnings.length > 0 && (
        <Link href="/sync" role="status" className="flex gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm hover:bg-amber-500/15">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600" />
          <span className="flex flex-col gap-1">{warnings.map((w) => <span key={w}>{w}</span>)}</span>
        </Link>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {kpi(t("kpi.sales"), (s) => s.total, "egp")}
        {kpi(t("kpi.orders"), (s) => s.orders, "count")}
        {kpi(t("kpi.avgTicket"), (s) => averageTicket(s.total, s.orders), "egp")}
        {kpi(t("kpi.profit"), profit, "egp")}
        {kpi(t("kpi.returns"), (s) => s.refund_total, "egp", true)}
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">
        {t("sameTime", { time: data.compared_at, full: egp(k.yesterday_full.total) })}
        {k.today.cost_missing_lines > 0 && ` ${t("missingCost", { count: formatNumber(k.today.cost_missing_lines, locale) })}`}
      </p>

      <Card>
        <CardHeader><CardTitle>{t("hourlyTitle")}</CardTitle></CardHeader>
        <CardContent><HourlyChart points={data.hourly} cutoff={cutoff} currentHour={currentHour} /></CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {data.by_store.length > 1 && (
          <Card className="lg:col-span-2">
            <CardHeader><CardTitle>{t("byStore")}</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("store")}</TableHead>
                    <TableHead className="text-end">{t("kpi.orders")}</TableHead>
                    <TableHead className="text-end">{t("kpi.sales")}</TableHead>
                    <TableHead className="text-end">{t("kpi.returns")}</TableHead>
                    <TableHead className="text-end">{t("netSales")}</TableHead>
                    <TableHead className="text-end">{t("kpi.profit")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.by_store.map((s) => (
                    <TableRow key={s.store_id}>
                      <TableCell><Link href={`/reports/sales?store=${s.store_id}`} className="hover:underline">{s.name}</Link></TableCell>
                      <TableCell className="text-end tabular-nums">{formatNumber(s.orders, locale)}</TableCell>
                      <TableCell className="text-end tabular-nums"><span dir="ltr">{egp(s.total)}</span></TableCell>
                      <TableCell className="text-end tabular-nums"><span dir="ltr">{egp(s.refund_total)}</span></TableCell>
                      <TableCell className="text-end tabular-nums"><span dir="ltr">{egp(netSales(s))}</span></TableCell>
                      <TableCell className="text-end tabular-nums"><span dir="ltr">{egp(profit(s))}</span></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="flex flex-row items-center gap-2">
            <CardTitle className="flex-1">{t("lowStock")}</CardTitle>
            {data.low_stock.count > 0 && <Badge variant="destructive">{formatNumber(data.low_stock.count, locale)}</Badge>}
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {data.low_stock.count === 0 ? (
              <p className="flex items-center gap-2 text-muted-foreground"><CircleCheckIcon className="size-4" />{t("noLowStock")}</p>
            ) : (
              <>
                <ul className="flex flex-col divide-y">
                  {data.low_stock.top.map((v) => (
                    <li key={`${v.store_name}:${v.variant_id}`} className="flex items-center justify-between gap-2 py-1.5">
                      <span className="min-w-0 truncate">{locale === "en" ? v.name_en : v.name_ar}
                        {ctx.stores.length > 1 && <span className="text-xs text-muted-foreground"> · {v.store_name}</span>}</span>
                      <span dir="ltr" className={v.on_hand <= 0 ? "text-destructive tabular-nums" : "tabular-nums"}>
                        {v.sell_by === "weight" ? formatWeight(v.on_hand, locale) : formatNumber(v.on_hand, locale)}
                      </span>
                    </li>
                  ))}
                </ul>
                <Link href="/inventory/low-stock" className="text-sm underline-offset-4 hover:underline">{t("viewLowStock")}</Link>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>{t("registers")}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {watch.length === 0 ? (
              <p className="flex items-center gap-2 text-muted-foreground"><CircleCheckIcon className="size-4" />{t("allSynced", { count: formatNumber(registers.length, locale) })}</p>
            ) : (
              <ul className="flex flex-col divide-y">
                {watch.map((r) => (
                  <li key={r.registerId} className="flex items-center justify-between gap-2 py-1.5">
                    <span>{r.storeName} · {r.registerName}</span>
                    <span className="text-xs text-muted-foreground">
                      {r.pendingCount > 0 && tSync("registers.pending", { count: formatNumber(r.pendingCount, locale) })}
                      {r.lastSeenAt && ` · ${t("lastSeen", { at: formatDateTime(r.lastSeenAt, locale) })}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <Link href="/sync" className="text-sm underline-offset-4 hover:underline">{t("viewSync")}</Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
