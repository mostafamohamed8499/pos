import "server-only";
import { getTranslations } from "next-intl/server";
import {
  averageTicket, changeBp, grossProfit, marginBp, netRevenue, netSales,
} from "@/lib/business-day";
import {
  rangeArgs, rpc, ZERO_SUMS, type ReportFilters, type SalesSumsRow,
} from "./queries";
import type { Kpi, ReportRow, ReportTable } from "./table";

// One builder per report: RPC data → KPIs and tables (raw values; formatted on screen, in Excel and in print).

export const REPORT_KEYS = [
  "sales", "products", "categories", "cashiers", "payments", "discounts", "returns", "taxes", "customers",
  "stock", "movements", "shifts",
] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];

type Params = Record<string, string | string[] | undefined>;
type T = Awaited<ReturnType<typeof getTranslations<"reports">>>;
export type Built = { kpis?: Kpi[]; tables: ReportTable[]; warnings: string[]; total?: number; pageSize?: number };

type ItemSums = {
  id: string | null; name_ar?: string; name_en?: string | null; sku?: string | null; lines: number; units: number;
  grams: number; revenue: number; tax: number; discount: number; cost: number; cost_missing_lines: number;
  cost_missing_revenue: number; returned_units: number; returned_grams: number; damaged_units: number; damaged_grams: number;
  refund: number; refund_tax: number; returned_cost: number;
};

const profitOf = (s: SalesSumsRow) => grossProfit(s);
const itemProfit = (s: ItemSums) =>
  grossProfit({ total: s.revenue, tax_total: s.tax, cost: s.cost, refund_total: s.refund, refund_tax: s.refund_tax, returned_cost: s.returned_cost });
const itemRevenue = (s: ItemSums) => netRevenue({ total: s.revenue, tax_total: s.tax, refund_total: s.refund, refund_tax: s.refund_tax });

function costWarning(t: T, s: { cost_missing_lines: number; cost_missing_revenue: number }, egp: (v: number) => string) {
  return s.cost_missing_lines > 0
    ? t("warnings.missingCost", { count: String(s.cost_missing_lines), amount: egp(s.cost_missing_revenue) })
    : null;
}

/** The headline measures of any sales-based report. */
function salesKpis(t: T, cur: SalesSumsRow, prev: SalesSumsRow | null): Kpi[] {
  const p = <K>(fn: (s: SalesSumsRow) => K) => (prev ? fn(prev) : undefined);
  return [
    { label: t("kpi.sales"), kind: "egp", value: cur.total, previous: p((s) => s.total) },
    { label: t("kpi.orders"), kind: "count", value: cur.orders, previous: p((s) => s.orders) },
    { label: t("kpi.avgTicket"), kind: "egp", value: averageTicket(cur.total, cur.orders), previous: p((s) => averageTicket(s.total, s.orders)) },
    { label: t("kpi.discounts"), kind: "egp", value: cur.discount_total, previous: p((s) => s.discount_total), inverse: true },
    { label: t("kpi.returns"), kind: "egp", value: cur.refund_total, previous: p((s) => s.refund_total), inverse: true },
    { label: t("kpi.netSales"), kind: "egp", value: netSales(cur), previous: p((s) => netSales(s)) },
    { label: t("kpi.profit"), kind: "egp", value: profitOf(cur), previous: p((s) => profitOf(s)) },
    { label: t("kpi.margin"), kind: "percent", value: marginBp(profitOf(cur), netRevenue(cur)), previous: p((s) => marginBp(profitOf(s), netRevenue(s))) },
  ];
}

function salesRow(s: SalesSumsRow): ReportRow {
  const profit = profitOf(s);
  return {
    orders: s.orders, total: s.total, discount_total: s.discount_total, tax_total: s.tax_total,
    refund_total: s.refund_total, net_sales: netSales(s), net_revenue: netRevenue(s), cost: s.cost - s.returned_cost,
    profit, margin: marginBp(profit, netRevenue(s)), avg_ticket: averageTicket(s.total, s.orders),
  };
}

type SalesReport = { rows: Array<SalesSumsRow & { key: string }>; totals: Partial<SalesSumsRow> };
/** Drops nulls (an empty range sums to null in SQL) so they never overwrite zeros. */
function noNulls<T extends object>(x: T | undefined | null): Partial<T> {
  return Object.fromEntries(Object.entries(x ?? {}).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}
const sums = (x: Partial<SalesSumsRow> | undefined): SalesSumsRow => ({ ...ZERO_SUMS, ...noNulls(x) });
const ZERO_ITEMS: ItemSums = {
  id: null, lines: 0, units: 0, grams: 0, revenue: 0, tax: 0, discount: 0, cost: 0, cost_missing_lines: 0,
  cost_missing_revenue: 0, returned_units: 0, returned_grams: 0, damaged_units: 0, damaged_grams: 0, refund: 0,
  refund_tax: 0, returned_cost: 0,
};
const itemSums = (x: Partial<ItemSums> | undefined): ItemSums => ({ ...ZERO_ITEMS, ...noNulls(x) });

async function salesTotals(f: ReportFilters, range = { from: f.from, to: f.to }) {
  return sums((await rpc<SalesReport>("report_sales", { ...rangeArgs(f, range), p_group: "day" })).totals);
}

export type Formatters = {
  egp: (piasters: number) => string;
  weight: (grams: number) => string;
  number: (n: number) => string;
  weekday: (iso: number) => string;
  /** The item name in the UI language (English falls back to Arabic). */
  name: (ar: string | null | undefined, en: string | null | undefined) => string;
};

export async function buildReport(key: ReportKey, f: ReportFilters, params: Params, fmt: Formatters): Promise<Built> {
  const { egp } = fmt;
  const t = await getTranslations("reports");
  const c = (k: string, kind: ReportTable["columns"][number]["kind"], label: string, subKey?: string) => ({ key: k, kind, label, subKey });
  const salesCols = [
    c("orders", "count", t("cols.orders")), c("total", "egp", t("cols.sales")), c("discount_total", "egp", t("cols.discounts")),
    c("tax_total", "egp", t("cols.tax")), c("refund_total", "egp", t("cols.refunds")), c("net_sales", "egp", t("cols.netSales")),
    c("cost", "egp", t("cols.cost")), c("profit", "egp", t("cols.profit")), c("margin", "percent", t("cols.margin")),
  ];
  const warnings: string[] = [];

  switch (key) {
    case "sales": {
      const group = params.group === "hour" || params.group === "weekday" ? params.group : "day";
      const [cur, prev] = await Promise.all([
        rpc<SalesReport>("report_sales", { ...rangeArgs(f), p_group: group }),
        f.previous ? salesTotals(f, f.previous) : null,
      ]);
      const totals = sums(cur.totals);
      const w = costWarning(t, totals, egp);
      if (w) warnings.push(w);
      const label = (k: string) => group === "day" ? k : group === "hour" ? `${k.padStart(2, "0")}:00` : fmt.weekday(Number(k));
      return {
        kpis: salesKpis(t, totals, prev),
        warnings,
        tables: [{
          id: "sales", title: t(`groups.${group}`),
          columns: [c("label", group === "day" ? "date" : "text", t(`cols.${group}`)), c("avg_ticket", "egp", t("cols.avgTicket")), ...salesCols],
          rows: cur.rows.map((r) => ({ id: r.key, label: label(r.key), ...salesRow(sums(r)) })),
          totals: { label: null, ...salesRow(totals) },
          empty: t("empty"),
        }],
      };
    }

    case "products":
    case "categories": {
      const by = key === "categories" ? "category" : params.by === "variant" ? "variant" : "product";
      type Items = { rows: ItemSums[]; count: number; totals: Partial<ItemSums> };
      const [cur, prev] = await Promise.all([
        rpc<Items>("report_items", { ...rangeArgs(f), p_by: by, p_sort: "net", p_limit: 1000 }),
        f.previous ? rpc<Items>("report_items", { ...rangeArgs(f, f.previous), p_by: by, p_sort: "net", p_limit: 5000 }) : null,
      ]);
      const prevById = new Map((prev?.rows ?? []).map((r) => [r.id, itemRevenue(itemSums(r))]));
      const totals = itemSums(cur.totals);
      const w = costWarning(t, totals, egp);
      if (w) warnings.push(w);
      const row = (r: ItemSums): ReportRow => {
        const revenue = itemRevenue(r);
        const profit = itemProfit(r);
        const before = prevById.get(r.id);
        return {
          // A column the item doesn't sell in stays empty rather than 0.
          id: r.id, name: r.id === null ? t("uncategorized") : fmt.name(r.name_ar, r.name_en), sku: r.sku ?? null,
          units: r.units || null, grams: r.grams || null,
          net_revenue: revenue, cost: r.cost - r.returned_cost, profit, margin: marginBp(profit, revenue),
          refund: r.refund, previous: f.previous ? (before ?? 0) : null,
          change: f.previous ? changeBp(revenue, before ?? 0) : null,
        };
      };
      const prevTotal = prev ? itemRevenue(itemSums(prev.totals)) : null;
      return {
        warnings,
        tables: [{
          id: key, title: t(`titles.${key}`),
          note: cur.count > cur.rows.length ? t("topOf", { shown: String(cur.rows.length), count: String(cur.count) }) : null,
          columns: [
            c("name", "text", t(by === "category" ? "cols.category" : "cols.item"), "sku"),
            c("units", "count", t("cols.units")), c("grams", "grams", t("cols.weight")),
            c("net_revenue", "egp", t("cols.netRevenue")), c("cost", "egp", t("cols.cost")), c("profit", "egp", t("cols.profit")),
            c("margin", "percent", t("cols.margin")), c("refund", "egp", t("cols.refunds")),
            ...(f.previous ? [c("previous", "egp", t("cols.previous")), c("change", "change", t("cols.change"))] : []),
          ],
          rows: cur.rows.map((r) => {
            const out = row(itemSums(r));
            if (key === "categories" || by === "product") out.sku = null;
            return { ...out, name: r.id === null ? t("uncategorized") : (out.name || t("unnamed")) };
          }),
          totals: { ...row(totals), name: null, sku: null,
            previous: prevTotal, change: prevTotal !== null ? changeBp(itemRevenue(totals), prevTotal) : null },
          empty: t("empty"),
        }],
      };
    }

    case "cashiers": {
      type Cashiers = { rows: Array<SalesSumsRow & { member_id: string | null; name: string | null; role: string | null }> };
      const args = (range: { from: string; to: string }) => ({ ...rangeArgs(f, range, false) });
      const [cur, prev] = await Promise.all([
        rpc<Cashiers>("report_cashiers", args(f)),
        f.previous ? rpc<Cashiers>("report_cashiers", args(f.previous)) : null,
      ]);
      const prevBy = new Map((prev?.rows ?? []).map((r) => [r.member_id, r.total]));
      const tRoles = await getTranslations("roles");
      return {
        warnings,
        tables: [{
          id: "cashiers", title: t("titles.cashiers"),
          columns: [
            c("name", "text", t("cols.cashier"), "role"), c("orders", "count", t("cols.orders")), c("total", "egp", t("cols.sales")),
            c("avg_ticket", "egp", t("cols.avgTicket")), c("discount_total", "egp", t("cols.discounts")),
            c("approved_discounts", "count", t("cols.approvedDiscounts")), c("returns", "count", t("cols.returnsCount")),
            c("refund_total", "egp", t("cols.refunds")), c("net_sales", "egp", t("cols.netSales")), c("profit", "egp", t("cols.profit")),
            ...(f.previous ? [c("previous", "egp", t("cols.previousSales")), c("change", "change", t("cols.change"))] : []),
          ],
          rows: cur.rows.map((r) => ({
            id: r.member_id, name: r.name ?? t("unknownMember"), role: r.role ? tRoles(r.role as "cashier") : null,
            ...salesRow(sums(r)), approved_discounts: r.approved_discounts, returns: r.returns,
            previous: f.previous ? (prevBy.get(r.member_id) ?? 0) : null,
            change: f.previous ? changeBp(r.total, prevBy.get(r.member_id) ?? 0) : null,
          })),
          empty: t("empty"),
        }],
      };
    }

    case "payments": {
      type Pay = { rows: Array<{ kind: "sale" | "refund"; method: string; amount: number; payments: number }> };
      const [cur, prev] = await Promise.all([
        rpc<Pay>("report_payments", rangeArgs(f)),
        f.previous ? rpc<Pay>("report_payments", rangeArgs(f, f.previous)) : null,
      ]);
      const tPos = await getTranslations("pos");
      const methods = [...new Set([...cur.rows, ...(prev?.rows ?? [])].map((r) => r.method))];
      const pick = (rows: Pay["rows"], m: string, kind: string) => rows.find((r) => r.method === m && r.kind === kind);
      const rows = methods.map((m) => {
        const sale = pick(cur.rows, m, "sale");
        const refund = pick(cur.rows, m, "refund");
        const net = (sale?.amount ?? 0) - (refund?.amount ?? 0);
        const before = prev ? (pick(prev.rows, m, "sale")?.amount ?? 0) - (pick(prev.rows, m, "refund")?.amount ?? 0) : null;
        return {
          id: m, method: tPos(`methods.${m}` as "methods.cash"), sales: sale?.amount ?? 0, sale_count: sale?.payments ?? 0,
          refunds: refund?.amount ?? 0, refund_count: refund?.payments ?? 0, net,
          previous: before, change: before === null ? null : changeBp(net, before),
        };
      });
      const total = (k: "sales" | "sale_count" | "refunds" | "refund_count" | "net") => rows.reduce((a, r) => a + r[k], 0);
      const prevNet = prev ? rows.reduce((a, r) => a + (r.previous ?? 0), 0) : null;
      if (methods.includes("exchange")) warnings.push(t("warnings.exchange"));
      return {
        warnings,
        tables: [{
          id: "payments", title: t("titles.payments"),
          columns: [
            c("method", "text", t("cols.method")), c("sale_count", "count", t("cols.payments")), c("sales", "egp", t("cols.received")),
            c("refund_count", "count", t("cols.refundsCount")), c("refunds", "egp", t("cols.paidOut")), c("net", "egp", t("cols.net")),
            ...(f.previous ? [c("previous", "egp", t("cols.previous")), c("change", "change", t("cols.change"))] : []),
          ],
          rows,
          totals: { method: null, sales: total("sales"), sale_count: total("sale_count"), refunds: total("refunds"),
            refund_count: total("refund_count"), net: total("net"), previous: prevNet,
            change: prevNet === null ? null : changeBp(total("net"), prevNet) },
          empty: t("empty"),
        }],
      };
    }

    case "discounts": {
      type Cashiers = { rows: Array<SalesSumsRow & { member_id: string | null; name: string | null }> };
      const [days, cashiers, prev] = await Promise.all([
        rpc<SalesReport>("report_sales", { ...rangeArgs(f), p_group: "day" }),
        rpc<Cashiers>("report_cashiers", rangeArgs(f, f, false)),
        f.previous ? salesTotals(f, f.previous) : null,
      ]);
      const totals = sums(days.totals);
      const rate = (s: SalesSumsRow) => (s.subtotal ? Math.round((s.discount_total * 10000) / s.subtotal) : null);
      const row = (s: SalesSumsRow) => ({
        orders: s.orders, discounted_orders: s.discounted_orders, line_discounts: s.discount_total - s.order_discount,
        order_discount: s.order_discount, discount_total: s.discount_total, approved_discounts: s.approved_discounts, rate: rate(s),
      });
      const cols = [
        c("orders", "count", t("cols.orders")), c("discounted_orders", "count", t("cols.discountedOrders")),
        c("line_discounts", "egp", t("cols.lineDiscounts")), c("order_discount", "egp", t("cols.orderDiscounts")),
        c("discount_total", "egp", t("cols.discounts")), c("approved_discounts", "count", t("cols.approvedDiscounts")),
        c("rate", "percent", t("cols.discountRate")),
      ];
      return {
        warnings,
        kpis: [
          { label: t("kpi.discounts"), kind: "egp", value: totals.discount_total, previous: prev?.discount_total, inverse: true },
          { label: t("kpi.discountedOrders"), kind: "count", value: totals.discounted_orders, previous: prev?.discounted_orders, inverse: true },
          { label: t("kpi.approvedDiscounts"), kind: "count", value: totals.approved_discounts, previous: prev?.approved_discounts },
          { label: t("kpi.discountRate"), kind: "percent", value: rate(totals), previous: prev ? rate(prev) : undefined, inverse: true },
        ],
        tables: [
          { id: "days", title: t("groups.day"), columns: [c("label", "date", t("cols.day")), ...cols],
            rows: days.rows.map((r) => ({ id: r.key, label: r.key, ...row(sums(r)) })), totals: { label: null, ...row(totals) }, empty: t("empty") },
          { id: "cashiers", title: t("titles.cashiers"), columns: [c("name", "text", t("cols.cashier")), ...cols],
            rows: cashiers.rows.filter((r) => r.orders > 0).map((r) => ({ id: r.member_id, name: r.name ?? t("unknownMember"), ...row(sums(r)) })),
            empty: t("empty") },
        ],
      };
    }

    case "returns": {
      type Items = { rows: ItemSums[]; count: number; totals: Partial<ItemSums> };
      const [days, items, prev] = await Promise.all([
        rpc<SalesReport>("report_sales", { ...rangeArgs(f), p_group: "day" }),
        rpc<Items>("report_items", { ...rangeArgs(f), p_by: "variant", p_sort: "refund", p_limit: 500 }),
        f.previous ? salesTotals(f, f.previous) : null,
      ]);
      const totals = sums(days.totals);
      const rate = (s: SalesSumsRow) => (s.total ? Math.round((s.refund_total * 10000) / s.total) : null);
      return {
        warnings,
        kpis: [
          { label: t("kpi.returnsCount"), kind: "count", value: totals.returns, previous: prev?.returns, inverse: true },
          { label: t("kpi.returns"), kind: "egp", value: totals.refund_total, previous: prev?.refund_total, inverse: true },
          { label: t("kpi.returnedCost"), kind: "egp", value: totals.returned_cost, previous: prev?.returned_cost },
          { label: t("kpi.returnRate"), kind: "percent", value: rate(totals), previous: prev ? rate(prev) : undefined, inverse: true },
        ],
        tables: [
          { id: "days", title: t("groups.day"),
            columns: [c("label", "date", t("cols.day")), c("returns", "count", t("cols.returnsCount")),
              c("refund_total", "egp", t("cols.refunds")), c("refund_tax", "egp", t("cols.refundTax")), c("returned_cost", "egp", t("cols.returnedCost"))],
            rows: days.rows.filter((r) => r.returns > 0).map((r) => ({ id: r.key, label: r.key, returns: r.returns,
              refund_total: r.refund_total, refund_tax: r.refund_tax, returned_cost: r.returned_cost })),
            totals: { label: null, returns: totals.returns, refund_total: totals.refund_total, refund_tax: totals.refund_tax, returned_cost: totals.returned_cost },
            empty: t("emptyReturns") },
          { id: "items", title: t("titles.returnedItems"),
            columns: [c("name", "text", t("cols.item"), "sku"), c("returned_units", "count", t("cols.units")),
              c("returned_grams", "grams", t("cols.weight")), c("damaged_units", "count", t("cols.damagedUnits")),
              c("damaged_grams", "grams", t("cols.damagedWeight")),
              c("refund", "egp", t("cols.refunds")), c("returned_cost", "egp", t("cols.returnedCost"))],
            rows: items.rows.filter((r) => r.refund > 0 || r.returned_units > 0 || r.returned_grams > 0).map((r) => ({
              id: r.id, name: fmt.name(r.name_ar, r.name_en), sku: r.sku ?? null, returned_units: r.returned_units || null,
              returned_grams: r.returned_grams || null, damaged_units: r.damaged_units || null,
              damaged_grams: r.damaged_grams || null, refund: r.refund, returned_cost: r.returned_cost })),
            empty: t("emptyReturns") },
        ],
      };
    }

    case "taxes": {
      type Tax = { rows: Array<{ tax_rate_bp: number; revenue: number; tax: number; refund: number; refund_tax: number }> };
      const cur = await rpc<Tax>("report_taxes", rangeArgs(f));
      const rows = cur.rows.map((r) => ({
        id: String(r.tax_rate_bp), rate: r.tax_rate_bp, sales: r.revenue, taxable: r.revenue - r.tax, tax: r.tax,
        refunds: r.refund, refund_tax: r.refund_tax, net_tax: r.tax - r.refund_tax,
      }));
      const sum = (k: "sales" | "taxable" | "tax" | "refunds" | "refund_tax" | "net_tax") => rows.reduce((a, r) => a + r[k], 0);
      return {
        warnings,
        tables: [{
          id: "taxes", title: t("titles.taxes"),
          columns: [c("rate", "percent", t("cols.rate")), c("sales", "egp", t("cols.salesInclTax")), c("taxable", "egp", t("cols.taxable")),
            c("tax", "egp", t("cols.tax")), c("refunds", "egp", t("cols.refunds")), c("refund_tax", "egp", t("cols.refundTax")),
            c("net_tax", "egp", t("cols.netTax"))],
          rows,
          totals: { rate: null, sales: sum("sales"), taxable: sum("taxable"), tax: sum("tax"), refunds: sum("refunds"),
            refund_tax: sum("refund_tax"), net_tax: sum("net_tax") },
          empty: t("empty"),
        }],
      };
    }

    case "customers": {
      type Cust = {
        rows: Array<{ customer_id: string; name: string; phone: string | null; orders: number; total: number; refund_total: number;
          first_date: string | null; last_date: string | null }>;
        count: number; totals: { orders: number; total: number; refund_total: number };
      };
      const cur = await rpc<Cust>("report_customers", { ...rangeArgs(f), p_limit: 200 });
      return {
        warnings,
        kpis: [
          { label: t("kpi.customers"), kind: "count", value: cur.count },
          { label: t("kpi.orders"), kind: "count", value: cur.totals.orders },
          { label: t("kpi.sales"), kind: "egp", value: cur.totals.total },
          { label: t("kpi.avgTicket"), kind: "egp", value: averageTicket(cur.totals.total, cur.totals.orders) },
        ],
        tables: [{
          id: "customers", title: t("titles.customers"),
          note: cur.count > cur.rows.length ? t("topOf", { shown: String(cur.rows.length), count: String(cur.count) }) : null,
          columns: [c("name", "text", t("cols.customer"), "phone"), c("orders", "count", t("cols.orders")), c("total", "egp", t("cols.sales")),
            c("refund_total", "egp", t("cols.refunds")), c("net", "egp", t("cols.netSales")), c("avg_ticket", "egp", t("cols.avgTicket")),
            c("first_date", "date", t("cols.firstVisit")), c("last_date", "date", t("cols.lastVisit"))],
          rows: cur.rows.map((r) => ({ id: r.customer_id, name: r.name, phone: r.phone, orders: r.orders, total: r.total,
            refund_total: r.refund_total, net: r.total - r.refund_total, avg_ticket: averageTicket(r.total, r.orders),
            first_date: r.first_date, last_date: r.last_date })),
          empty: t("empty"),
        }],
      };
    }

    case "stock": {
      const kind = ["low", "dead", "slow", "negative"].includes(String(params.kind)) ? String(params.kind) : "valuation";
      const days = [7, 30, 60, 90, 180].includes(Number(params.days)) ? Number(params.days) : 30;
      type Stock = {
        rows: Array<{ store_id: string; store_name: string; variant_id: string; sell_by: "unit" | "weight"; cost: number | null;
          low_stock_threshold: number | null; on_hand: number; name_ar: string; name_en: string | null; sku: string | null; value: number;
          last_sold: string | null; sold: number; cover_days: number | null }>;
        count: number; picked_value: number;
        totals: { value: number; in_stock: number; units: number; grams: number; negative: number; low: number; missing_cost: number; dead: number };
      };
      const cur = await rpc<Stock>("report_stock", { p_org_id: f.orgId, p_store_id: f.store, p_kind: kind, p_days: days, p_limit: 1000 });
      if (cur.totals.missing_cost > 0) warnings.push(t("warnings.stockMissingCost", { count: String(cur.totals.missing_cost) }));
      const qty = (sellBy: string, v: number) => sellBy === "weight" ? { units: null, grams: v } : { units: v, grams: null };
      return {
        warnings,
        kpis: [
          { label: t("kpi.stockValue"), kind: "egp", value: cur.totals.value },
          { label: t("kpi.inStock"), kind: "count", value: cur.totals.in_stock },
          { label: t("kpi.lowStock"), kind: "count", value: cur.totals.low },
          { label: t("kpi.deadStock", { days: String(days) }), kind: "count", value: cur.totals.dead },
          { label: t("kpi.negativeStock"), kind: "count", value: cur.totals.negative },
        ],
        tables: [{
          id: "stock", title: t(`stockKinds.${kind as "valuation"}`),
          note: cur.count > cur.rows.length ? t("topOf", { shown: String(cur.rows.length), count: String(cur.count) }) : null,
          columns: [
            c("name", "text", t("cols.item"), "sku"), c("store", "text", t("cols.store")),
            c("units", "count", t("cols.onHandUnits")), c("grams", "grams", t("cols.onHandWeight")),
            c("unit_cost", "egp", t("cols.unitCost")), c("value", "egp", t("cols.value")),
            ...(kind === "low" ? [c("threshold", "text", t("cols.threshold"))] : []),
            c("last_sold", "date", t("cols.lastSold")), c("sold", "text", t("cols.soldIn", { days: String(days) })),
            ...(kind === "slow" ? [c("cover_days", "count", t("cols.coverDays"))] : []),
          ],
          rows: cur.rows.map((r) => ({
            id: `${r.store_id}:${r.variant_id}`, name: fmt.name(r.name_ar, r.name_en), sku: r.sku, store: r.store_name, ...qty(r.sell_by, r.on_hand),
            unit_cost: r.cost, value: r.value, threshold: r.low_stock_threshold === null ? null
              : r.sell_by === "weight" ? fmt.weight(r.low_stock_threshold) : fmt.number(r.low_stock_threshold),
            last_sold: r.last_sold, sold: r.sell_by === "weight" ? fmt.weight(r.sold) : fmt.number(r.sold), cover_days: r.cover_days,
          })),
          totals: kind === "valuation" ? { name: null, value: cur.picked_value } : null,
          empty: t("emptyStock"),
        }],
      };
    }

    case "movements": {
      const page = Math.max(1, Number(params.page) || 1);
      const TYPES = ["opening", "purchase", "return", "adjustment", "waste", "transfer_in", "transfer_out"];
      const type = TYPES.includes(String(params.type)) ? String(params.type) : null;
      type Mov = {
        rows: Array<{ id: string; created_at: string; store_name: string; type: string; reason_code: string | null; reason: string | null;
          qty_delta: number; unit_cost: number | null; sell_by: "unit" | "weight"; name_ar: string; name_en: string | null; sku: string | null; by: string | null }>;
        count: number;
        summary: Array<{ type: string; reason_code: string | null; movements: number; units: number; grams: number }>;
      };
      const cur = await rpc<Mov>("report_movements", {
        p_org_id: f.orgId, p_from: f.from, p_to: f.to, p_store_id: f.store, p_type: type, p_page: page,
      });
      const tInv = await getTranslations("inventory");
      const typeLabel = (ty: string, reason: string | null) =>
        tInv(`type.${ty}` as "type.sale") + (reason ? ` · ${tInv(`reasonCode.${reason}` as "reasonCode.count")}` : "");
      return {
        warnings, total: cur.count, pageSize: 50,
        tables: [
          { id: "summary", title: t("titles.movementSummary"),
            columns: [c("type", "text", t("cols.type")), c("movements", "count", t("cols.movements")),
              c("units", "count", t("cols.unitsDelta")), c("grams", "grams", t("cols.weightDelta"))],
            rows: cur.summary.map((s) => ({ id: `${s.type}:${s.reason_code}`, type: typeLabel(s.type, s.reason_code), movements: s.movements,
              units: s.units, grams: s.grams })),
            empty: t("emptyMovements") },
          { id: "movements", title: t("titles.movements"),
            columns: [c("created_at", "datetime", t("cols.when")), c("name", "text", t("cols.item"), "sku"), c("store", "text", t("cols.store")),
              c("type", "text", t("cols.type"), "reason"), c("units", "count", t("cols.unitsDelta")), c("grams", "grams", t("cols.weightDelta")),
              c("unit_cost", "egp", t("cols.unitCost")), c("by", "text", t("cols.by"))],
            rows: cur.rows.map((m) => ({ id: m.id, created_at: m.created_at, name: fmt.name(m.name_ar, m.name_en), sku: m.sku, store: m.store_name,
              type: typeLabel(m.type, m.reason_code), reason: m.reason, units: m.sell_by === "unit" ? m.qty_delta : null,
              grams: m.sell_by === "weight" ? m.qty_delta : null, unit_cost: m.unit_cost, by: m.by })),
            empty: t("emptyMovements") },
        ],
      };
    }

    case "shifts": {
      type Sh = {
        rows: Array<{ id: string; z_number: string | null; store_name: string; register_name: string; cashier_name: string | null;
          status: string; opened_at: string; closed_at: string | null; opening_cash: number; expected_cash: number | null;
          counted_cash: number | null; cash_difference: number | null; variance_status: string | null }>;
        totals: { shifts: number; closed: number; variance: number; short: number; over: number; pending: number };
      };
      const cur = await rpc<Sh>("report_shifts", rangeArgs(f));
      const tShifts = await getTranslations("shifts");
      return {
        warnings,
        kpis: [
          { label: t("kpi.shifts"), kind: "count", value: cur.totals.shifts },
          { label: t("kpi.short"), kind: "egp", value: cur.totals.short },
          { label: t("kpi.over"), kind: "egp", value: cur.totals.over },
          { label: t("kpi.pendingVariances"), kind: "count", value: cur.totals.pending },
        ],
        tables: [{
          id: "shifts", title: t("titles.shifts"), hrefKey: "href",
          columns: [c("z", "text", t("cols.zNumber"), "register"), c("cashier", "text", t("cols.cashier")),
            c("opened_at", "datetime", t("cols.opened")), c("closed_at", "datetime", t("cols.closed")),
            c("opening_cash", "egp", t("cols.openingCash")), c("expected_cash", "egp", t("cols.expected")),
            c("counted_cash", "egp", t("cols.counted")), c("cash_difference", "egp", t("cols.variance")), c("status", "text", t("cols.status"))],
          rows: cur.rows.map((s) => ({
            id: s.id, href: `/shifts/${s.id}`, z: s.z_number ?? "—", register: `${s.store_name} · ${s.register_name}`, cashier: s.cashier_name,
            opened_at: s.opened_at, closed_at: s.closed_at, opening_cash: s.opening_cash, expected_cash: s.expected_cash,
            counted_cash: s.counted_cash, cash_difference: s.cash_difference,
            status: s.variance_status === "pending" ? tShifts("statuses.pending") : tShifts(`statuses.${s.status}` as "statuses.open"),
          })),
          totals: { z: null, cash_difference: cur.totals.variance },
          empty: t("empty"),
        }],
      };
    }
  }
}

