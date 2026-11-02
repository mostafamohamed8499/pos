import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { ChevronRightIcon } from "lucide-react";
import { ListPagination } from "@/components/data/list-pagination";
import { buildReport, REPORT_KEYS, type ReportKey } from "@/features/reports/builders";
import { completenessWarnings } from "@/features/reports/completeness";
import { ReportFilters } from "@/features/reports/components/report-filters";
import { ReportView } from "@/features/reports/components/report-view";
import { formatCell } from "@/features/reports/format";
import { completeness, filterOptions, reportFilters } from "@/features/reports/queries";
import type { Locale } from "@/i18n/config";
import { hasFeature, requireEditor } from "@/lib/auth";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatWeight } from "@/lib/weight";

// Owners/managers only (the database refuses everyone else too). Filters live in the URL.
export default async function ReportPage({ params, searchParams }: PageProps<"/reports/[report]">) {
  const ctx = await requireEditor();
  const { report } = await params;
  if (!(REPORT_KEYS as readonly string[]).includes(report)) notFound();
  const key = report as ReportKey;
  const sp = await searchParams;
  const t = await getTranslations("reports");
  const locale = (await getLocale()) as Locale;
  const filters = await reportFilters(ctx, sp);
  const fmt = {
    egp: (v: number) => formatEgp(v, locale),
    weight: (g: number) => formatWeight(g, locale),
    number: (n: number) => formatNumber(n, locale),
    dateTime: (iso: string) => formatDateTime(iso, locale),
    // 2024-01-01 is a Monday: ISO weekday n is 2024-01-0n.
    weekday: (iso: number) => formatDateTime(`2024-01-0${iso}T12:00:00Z`, locale, { weekday: "long", timeZone: "UTC" }),
    name: (ar: string | null | undefined, en: string | null | undefined) => (locale === "en" ? en || ar : ar) || "",
    list: (items: string[]) => items.join(locale === "ar" ? "، " : ", "),
  };

  const ranged = key !== "stock";
  const [built, gaps, opts] = await Promise.all([
    buildReport(key, filters, sp, fmt),
    completeness(ranged ? filters : { orgId: filters.orgId, store: filters.store }),
    filterOptions(ctx, filters.store),
  ]);
  const day = (d: string) => formatCell(d, "date", locale);
  const lines = [
    ctx.org.name,
    filters.store ? ctx.stores.find((s) => s.id === filters.store)?.name ?? "" : t("filters.allStores"),
    ...(ranged ? [t("meta.period", { from: day(filters.from), to: day(filters.to) })] : [t("meta.asOf", { at: fmt.dateTime(new Date().toISOString()) })]),
    ...(filters.register ? [`${t("filters.register")}: ${opts.registers.find((r) => r.value === filters.register)?.label ?? "—"}`] : []),
    ...(filters.member ? [`${t("filters.cashier")}: ${opts.members.find((m) => m.value === filters.member)?.label ?? "—"}`] : []),
    ...(filters.previous && built.kpis ? [t("meta.compared", { from: day(filters.previous.from), to: day(filters.previous.to) })] : []),
  ];
  const warnings = [...(await completenessWarnings(gaps, fmt)), ...built.warnings];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <nav data-print="hide" className="flex items-center gap-1 text-sm text-muted-foreground">
        <Link href="/reports" className="hover:underline">{t("title")}</Link>
        <ChevronRightIcon className="size-4 rtl:-scale-x-100" />
        <span>{t(`titles.${key}`)}</span>
      </nav>
      <ReportView
        meta={{ title: t(`titles.${key}`), fileName: `${key}-${filters.from}-${filters.to}`, lines, warnings }}
        kpis={built.kpis}
        tables={built.tables}
        canExport={hasFeature(ctx.subscription, "reports_export")}
      >
        <ReportFilters ctx={ctx} report={key} filters={filters} options={opts} />
      </ReportView>
      {built.total !== undefined && built.pageSize && (
        <div data-print="hide">
          <ListPagination page={Math.max(1, Number(sp.page) || 1)} pageSize={built.pageSize} total={built.total} searchParams={sp} pathname={`/reports/${key}`} />
        </div>
      )}
    </div>
  );
}
