import { getTranslations } from "next-intl/server";
import { FilterSelect } from "@/components/data/filter-select";
import type { AppContext } from "@/lib/auth";
import { DateRange } from "@/features/controls/components/date-range";
import type { ReportKey } from "../builders";
import type { filterOptions, ReportFilters as Filters } from "../queries";

type Option = { value: string | null; label: string };

/** The filter bar: range, comparison, branch, register, cashier, plus the report's own options. Server component. */
export async function ReportFilters({ ctx, report, filters, options: opts }: {
  ctx: AppContext; report: ReportKey; filters: Filters; options: Awaited<ReturnType<typeof filterOptions>>;
}) {
  const t = await getTranslations("reports");
  const tInv = await getTranslations("inventory");
  const ranged = report !== "stock";
  const byRegister = !["stock", "movements"].includes(report);
  const byMember = !["stock", "movements", "cashiers", "discounts"].includes(report);
  const compares = ["sales", "products", "categories", "cashiers", "payments", "discounts", "returns"].includes(report);

  const extra: Array<{ param: string; label: string; options: Option[]; defaultValue?: string }> = [];
  if (report === "sales") {
    extra.push({ param: "group", label: t("filters.group"), defaultValue: "day",
      options: (["day", "hour", "weekday"] as const).map((g) => ({ value: g, label: t(`groups.${g}`) })) });
  }
  if (report === "products") {
    extra.push({ param: "by", label: t("filters.by"), defaultValue: "product",
      options: [{ value: "product", label: t("by.product") }, { value: "variant", label: t("by.variant") }] });
  }
  if (report === "stock") {
    extra.push({ param: "kind", label: t("filters.stockKind"), defaultValue: "valuation",
      options: (["valuation", "low", "dead", "slow", "negative"] as const).map((k) => ({ value: k, label: t(`stockKinds.${k}`) })) });
    extra.push({ param: "days", label: t("filters.days"), defaultValue: "30",
      options: ["7", "30", "60", "90", "180"].map((d) => ({ value: d, label: t("daysOption", { days: d }) })) });
  }
  if (report === "movements") {
    extra.push({ param: "type", label: t("filters.type"),
      options: [{ value: null, label: t("filters.allTypes") },
        ...["purchase", "adjustment", "waste", "return", "opening", "transfer_in", "transfer_out"]
          .map((ty) => ({ value: ty, label: tInv(`type.${ty}` as "type.sale") }))] });
  }

  return (
    <div data-print="hide" className="flex flex-wrap items-center gap-2">
      {ranged && <DateRange from={filters.from} to={filters.to} />}
      {compares && (
        <FilterSelect param="compare" label={t("filters.compare")} defaultValue="prev"
          options={(["prev", "year", "none"] as const).map((c) => ({ value: c, label: t(`compare.${c}`) }))} />
      )}
      {ctx.stores.length > 1 && (
        <FilterSelect param="store" label={t("filters.store")} clears={["register", "member", "page"]}
          options={[{ value: null, label: t("filters.allStores") }, ...ctx.stores.map((s) => ({ value: s.id, label: s.name }))]} />
      )}
      {byRegister && (
        <FilterSelect param="register" label={t("filters.register")}
          options={[{ value: null, label: t("filters.allRegisters") }, ...opts.registers]} />
      )}
      {byMember && (
        <FilterSelect param="member" label={t("filters.cashier")}
          options={[{ value: null, label: t("filters.allCashiers") }, ...opts.members]} />
      )}
      {extra.map((e) => <FilterSelect key={e.param} {...e} />)}
    </div>
  );
}
