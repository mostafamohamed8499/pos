import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FilterSelect } from "@/components/data/filter-select";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import { DateRange } from "@/features/controls/components/date-range";
import { dateRange } from "@/features/controls/queries";
import type { Locale } from "@/i18n/config";
import { hasFeature, requireEditor } from "@/lib/auth";
import { NotInPlan } from "@/features/billing/components/not-in-plan";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { createClient } from "@/lib/supabase/server";

type Summary = {
  member_id: string; name: string | null; role: string; void_lines: number; void_lines_amount: number; void_carts: number;
  void_carts_amount: number; no_sales: number; reprints: number; overrides: number; refunds: number; refunds_amount: number;
  no_receipt: number; late: number; sales: number; sales_amount: number; discounts: number; discounts_amount: number;
  approved_discounts: number; shifts: number; variance: number; short: number; over: number; pending: number;
};
type EventRow = { at: string; kind: string; member_id: string | null; name: string | null; store_name: string | null;
  register_code: string | null; amount: number; quantity: number | null; ref: string | null; detail: Record<string, unknown> };

const KINDS = ["void_line", "void_cart", "no_sale", "reprint", "price_override", "refund", "discount", "variance"] as const;
const UUID = /^[0-9a-f-]{36}$/i;

// Owners/managers: per cashier, what could hide a loss: voids, refunds, discounts, no-sale opens,
// price overrides and drawer variances; then the events behind each number.
export default async function LossPreventionPage({ searchParams }: PageProps<"/loss-prevention">) {
  const ctx = await requireEditor();
  if (!hasFeature(ctx.subscription, "loss_prevention")) return <NotInPlan isOwner={ctx.role === "owner"} />;
  const params = await searchParams;
  const t = await getTranslations("lossPrevention");
  const tRoles = await getTranslations("roles");
  const locale = (await getLocale()) as Locale;
  const range = dateRange(params);
  const store = typeof params.store === "string" && UUID.test(params.store) ? params.store : null;
  const register = typeof params.register === "string" && UUID.test(params.register) ? params.register : null;
  const member = typeof params.member === "string" && UUID.test(params.member) ? params.member : null;
  const kind = typeof params.kind === "string" && (KINDS as readonly string[]).includes(params.kind) ? params.kind : null;
  const page = pageFrom(params.page);
  const supabase = await createClient();

  const [summaryRes, eventsRes, registersRes] = await Promise.all([
    supabase.rpc("loss_prevention_summary", { p_org_id: ctx.org.id, p_from: range.fromTs, p_to: range.toTs, p_store_id: store ?? undefined, p_register_id: register ?? undefined }),
    supabase.rpc("loss_prevention_events", {
      p_org_id: ctx.org.id, p_from: range.fromTs, p_to: range.toTs, p_store_id: store ?? undefined, p_register_id: register ?? undefined,
      p_member_id: member ?? undefined, p_kind: kind ?? undefined, p_page: page,
    }),
    supabase.from("registers").select("id, name, store_id").in("store_id", ctx.stores.map((s) => s.id)).order("name"),
  ]);
  const summary = (summaryRes.data ?? []) as unknown as Summary[];
  const events = (eventsRes.data ?? { total: 0, rows: [] }) as unknown as { total: number; rows: EventRow[] };
  const egp = (v: number) => formatEgp(v, locale);
  const n = (v: number) => formatNumber(v, locale);
  const drill = (memberId: string, k: string | null) => {
    const q = new URLSearchParams();
    for (const [key, v] of Object.entries(params)) if (typeof v === "string" && key !== "page" && key !== "member" && key !== "kind") q.set(key, v);
    q.set("member", memberId);
    if (k) q.set("kind", k);
    return `/loss-prevention?${q.toString()}#events`;
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <DateRange from={range.from} to={range.to} />
        <FilterSelect param="store" label={t("store")} options={[{ value: null, label: t("allStores") }, ...ctx.stores.map((s) => ({ value: s.id, label: s.name }))]} />
        <FilterSelect param="register" label={t("register")}
          options={[{ value: null, label: t("allRegisters") }, ...(registersRes.data ?? []).filter((r) => !store || r.store_id === store).map((r) => ({ value: r.id, label: r.name }))]} />
      </div>

      <Card>
        <CardContent className="overflow-x-auto p-0">
          {summary.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{t("empty")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("member")}</TableHead>
                  <TableHead>{t("cols.sales")}</TableHead>
                  <TableHead>{t("cols.voids")}</TableHead>
                  <TableHead>{t("cols.refunds")}</TableHead>
                  <TableHead>{t("cols.discounts")}</TableHead>
                  <TableHead>{t("cols.noSale")}</TableHead>
                  <TableHead>{t("cols.overrides")}</TableHead>
                  <TableHead>{t("cols.variance")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.map((s) => (
                  <TableRow key={s.member_id} data-state={member === s.member_id ? "selected" : undefined}>
                    <TableCell>
                      <Link href={drill(s.member_id, null)} className="font-medium underline-offset-4 hover:underline">{s.name ?? tRoles(s.role as "cashier")}</Link>
                      <div className="text-xs text-muted-foreground">{tRoles(s.role as "cashier")}</div>
                    </TableCell>
                    <TableCell>{n(s.sales)} · {egp(s.sales_amount)}</TableCell>
                    <TableCell>
                      <Link href={drill(s.member_id, "void_line")} className="hover:underline">{t("voidLines", { count: n(s.void_lines), amount: egp(s.void_lines_amount) })}</Link>
                      <br />
                      <Link href={drill(s.member_id, "void_cart")} className="hover:underline">{t("voidCarts", { count: n(s.void_carts), amount: egp(s.void_carts_amount) })}</Link>
                    </TableCell>
                    <TableCell>
                      <Link href={drill(s.member_id, "refund")} className="hover:underline">{n(s.refunds)} · {egp(s.refunds_amount)}</Link>
                      {(s.no_receipt > 0 || s.late > 0) && <div className="text-xs text-muted-foreground">{t("noReceiptLate", { noReceipt: n(s.no_receipt), late: n(s.late) })}</div>}
                    </TableCell>
                    <TableCell>
                      <Link href={drill(s.member_id, "discount")} className="hover:underline">{n(s.discounts)} · {egp(s.discounts_amount)}</Link>
                      {s.approved_discounts > 0 && <div className="text-xs text-muted-foreground">{t("approved", { count: n(s.approved_discounts) })}</div>}
                    </TableCell>
                    <TableCell><Link href={drill(s.member_id, "no_sale")} className="hover:underline">{n(s.no_sales)}</Link></TableCell>
                    <TableCell><Link href={drill(s.member_id, "price_override")} className="hover:underline">{n(s.overrides)}</Link></TableCell>
                    <TableCell>
                      <Link href={drill(s.member_id, "variance")} className="hover:underline">
                        <span dir="ltr" className={s.variance < 0 ? "text-destructive" : ""}>{egp(s.variance)}</span>
                      </Link>
                      {s.shifts > 0 && <div className="text-xs text-muted-foreground">{t("shortOver", { shifts: n(s.shifts), short: egp(s.short), over: egp(s.over) })}</div>}
                      {s.pending > 0 && <div className="text-xs text-destructive">{t("pending", { count: n(s.pending) })}</div>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card id="events">
        <CardHeader className="flex flex-row flex-wrap items-center gap-2">
          <CardTitle className="flex-1">{t("eventsTitle", { count: n(events.total) })}</CardTitle>
          <FilterSelect param="kind" label={t("kind")} options={[{ value: null, label: t("allKinds") }, ...KINDS.map((k) => ({ value: k, label: t(`kinds.${k}`) }))]} />
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          {events.rows.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{t("noEvents")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("when")}</TableHead>
                  <TableHead>{t("kind")}</TableHead>
                  <TableHead>{t("member")}</TableHead>
                  <TableHead>{t("register")}</TableHead>
                  <TableHead>{t("amount")}</TableHead>
                  <TableHead>{t("ref")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.rows.map((e, i) => (
                  <TableRow key={i}>
                    <TableCell>{formatDateTime(e.at, locale, { dateStyle: "short", timeStyle: "short" })}</TableCell>
                    <TableCell>
                      {t(`kinds.${e.kind}` as "kinds.refund")}
                      {e.detail.approved === true && <span className="text-xs text-muted-foreground"> · {t("approvedShort")}</span>}
                    </TableCell>
                    <TableCell>{e.name ?? "—"}</TableCell>
                    <TableCell>{[e.store_name, e.register_code].filter(Boolean).join(" · ")}</TableCell>
                    <TableCell>{egp(e.amount)}</TableCell>
                    <TableCell dir="ltr">
                      {e.kind === "variance" && e.ref ? <Link href={`/shifts/${e.ref}`} className="underline underline-offset-4">{t("openShift")}</Link> : (e.ref ?? "")}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <ListPagination page={page} pageSize={50} total={events.total} searchParams={params} pathname="/loss-prevention" />
    </div>
  );
}
