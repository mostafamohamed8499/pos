import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FilterSelect } from "@/components/data/filter-select";
import { DateRange } from "@/features/controls/components/date-range";
import { dateRange, shiftList } from "@/features/controls/queries";
import type { Locale } from "@/i18n/config";
import { requireEditor } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { formatEgp } from "@/lib/money";

// Owners/managers: the drawers of the active branch, with their counts and variances.
export default async function ShiftsPage({ searchParams }: PageProps<"/shifts">) {
  const ctx = await requireEditor();
  const params = await searchParams;
  const t = await getTranslations("shifts");
  const locale = (await getLocale()) as Locale;
  const range = dateRange(params);
  const status = typeof params.status === "string" ? params.status : null;
  const shifts = await shiftList(ctx, range, status);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description", { store: ctx.store?.name ?? "—" })}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <DateRange from={range.from} to={range.to} />
        <FilterSelect
          param="status"
          label={t("status")}
          options={[
            { value: null, label: t("statuses.all") },
            { value: "open", label: t("statuses.open") },
            { value: "closed", label: t("statuses.closed") },
            { value: "pending", label: t("statuses.pending") },
          ]}
        />
      </div>
      <Card>
        <CardContent className="overflow-x-auto p-0">
          {shifts.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{t("empty")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("opened")}</TableHead>
                  <TableHead>{t("zNumber")}</TableHead>
                  <TableHead>{t("register")}</TableHead>
                  <TableHead>{t("cashier")}</TableHead>
                  <TableHead>{t("counted")}</TableHead>
                  <TableHead>{t("expected")}</TableHead>
                  <TableHead>{t("variance")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shifts.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>
                      <Link href={`/shifts/${s.id}`} className="font-medium underline-offset-4 hover:underline">
                        {formatDateTime(s.openedAt, locale, { dateStyle: "short", timeStyle: "short" })}
                      </Link>
                    </TableCell>
                    <TableCell dir="ltr">{s.zNumber ?? "—"}</TableCell>
                    <TableCell>{s.registerName}</TableCell>
                    <TableCell>{s.cashierName ?? "—"}</TableCell>
                    <TableCell>{s.counted === null ? <Badge variant="secondary">{t("statuses.open")}</Badge> : formatEgp(s.counted, locale)}</TableCell>
                    <TableCell>{s.expected === null ? "—" : formatEgp(s.expected, locale)}</TableCell>
                    <TableCell>
                      {s.variance === null ? "—" : (
                        <span className="flex items-center gap-2">
                          <span dir="ltr" className={s.variance < 0 ? "text-destructive" : ""}>{formatEgp(s.variance, locale)}</span>
                          {s.varianceStatus === "pending" && <Badge variant="destructive">{t("statuses.pending")}</Badge>}
                          {s.varianceStatus === "approved" && <Badge variant="outline">{t("approvedBadge")}</Badge>}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
