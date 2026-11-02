"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { FileSpreadsheetIcon, PrinterIcon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { excelCell, formatCell } from "../format";
import type { Kpi, ReportMeta, ReportTable } from "../table";
import { KpiCard } from "./kpi-card";

const NUMERIC = new Set(["egp", "grams", "count", "percent", "change"]);

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A report: print header, warnings, KPIs and tables, with Excel and Print / PDF. */
export function ReportView({ meta, kpis, tables, children, canExport = true }: {
  meta: ReportMeta; kpis?: Kpi[]; tables: ReportTable[]; children?: React.ReactNode;
  /** The plan's reports_export flag: Excel and print are hidden without it. */
  canExport?: boolean;
}) {
  const t = useTranslations("reports");
  const locale = useLocale() as Locale;
  const [busy, setBusy] = useState(false);

  async function exportExcel() {
    setBusy(true);
    try {
      const { default: writeXlsxFile } = await import("write-excel-file/browser");
      const bold = (value: string) => ({ value, fontWeight: "bold" as const });
      const head = [
        [bold(meta.title)],
        ...meta.lines.map((l) => [l]),
        [t("export.printedAt", { at: formatDateTime(new Date(), locale) })],
        ...meta.warnings.map((w) => [`⚠ ${w}`]),
        [],
      ];
      const sheets = [];
      if (kpis?.length) {
        sheets.push({
          sheet: t("export.summary"),
          data: [...head, [bold(t("export.measure")), bold(t("export.value")), bold(t("export.previous"))],
            ...kpis.map((k) => [k.label, excelCell(k.value, k.kind, locale), excelCell(k.previous ?? null, k.kind, locale)])],
          columns: [{ width: 34 }, { width: 18 }, { width: 18 }],
        });
      }
      for (const table of tables) {
        const header = table.columns.map((c) => bold(c.label));
        const body = table.rows.map((r) => table.columns.map((c) => excelCell(r[c.key] ?? null, c.kind, locale)));
        const totals = table.totals ? [table.columns.map((c, i) => i === 0 && !NUMERIC.has(c.kind)
          ? bold(t("totals")) : excelCell(table.totals?.[c.key] ?? null, c.kind, locale))] : [];
        sheets.push({
          sheet: (table.title ?? meta.title).slice(0, 31),
          data: [...head, ...(table.note ? [[table.note]] : []), header, ...body, ...totals],
          columns: table.columns.map((c) => ({ width: c.kind === "text" ? 32 : c.kind === "datetime" ? 22 : 15 })),
        });
      }
      const rightToLeft = locale === "ar";
      const blob = await writeXlsxFile(sheets.map((s, i) => ({
        data: s.data, sheet: `${i + 1}. ${s.sheet}`.replace(/[\\/?*[\]:]/g, " ").slice(0, 31), columns: s.columns, rightToLeft,
      }))).toBlob();
      download(blob, `${meta.fileName}.xlsx`);
    } catch {
      toast.error(t("export.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-report-print className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold">{meta.title}</h1>
          <div className="hidden text-sm print:block">
            {meta.lines.map((l) => <div key={l}>{l}</div>)}
            <div>{t("export.printedAt", { at: formatDateTime(new Date(), locale) })}</div>
          </div>
        </div>
        {canExport && (
          <div data-print="hide" className="flex gap-2">
            <Button variant="outline" size="sm" onClick={exportExcel} disabled={busy}>
              <FileSpreadsheetIcon /> {t("export.excel")}
            </Button>
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <PrinterIcon /> {t("export.print")}
            </Button>
          </div>
        )}
      </div>

      {children}

      {meta.warnings.map((w) => (
        <div key={w} role="status" className="flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600" />
          <span>{w}</span>
        </div>
      ))}

      {kpis && kpis.length > 0 && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {kpis.map((k) => <KpiCard key={k.label} kpi={k} />)}
        </div>
      )}

      {tables.map((table) => (
        <Card key={table.id} className="break-inside-avoid-page">
          {(table.title || table.note) && (
            <CardHeader className="flex flex-row flex-wrap items-baseline gap-2">
              {table.title && <CardTitle className="flex-1">{table.title}</CardTitle>}
              {table.note && <span className="text-xs text-muted-foreground">{table.note}</span>}
            </CardHeader>
          )}
          <CardContent className="overflow-x-auto p-0">
            {table.rows.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">{table.empty}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    {table.columns.map((c) => (
                      <TableHead key={c.key} className={cn(NUMERIC.has(c.kind) && "text-end")}>{c.label}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {table.rows.map((row, i) => (
                    <TableRow key={String(row.id ?? row.key ?? i)}>
                      {table.columns.map((c, ci) => {
                        const text = formatCell(row[c.key] ?? null, c.kind, locale);
                        const value = Number(row[c.key]);
                        const href = ci === 0 && table.hrefKey ? row[table.hrefKey] : null;
                        return (
                          <TableCell key={c.key} className={cn(NUMERIC.has(c.kind) && "text-end tabular-nums",
                            c.kind === "change" && value > 0 && "text-emerald-700 dark:text-emerald-400",
                            (c.kind === "change" || c.kind === "egp") && value < 0 && "text-destructive")}>
                            <span dir={NUMERIC.has(c.kind) ? "ltr" : undefined}>
                              {href ? <Link href={String(href)} className="underline-offset-4 hover:underline">{text}</Link> : text}
                            </span>
                            {c.subKey && row[c.subKey] != null && (
                              <div className="text-xs text-muted-foreground">{String(row[c.subKey])}</div>
                            )}
                          </TableCell>
                        );
                      })}
                    </TableRow>
                  ))}
                </TableBody>
                {table.totals && (
                  <TableFooter>
                    <TableRow>
                      {table.columns.map((c, i) => (
                        <TableCell key={c.key} className={cn("font-semibold", NUMERIC.has(c.kind) && "text-end tabular-nums")}>
                          <span dir={NUMERIC.has(c.kind) ? "ltr" : undefined}>
                            {i === 0 && !NUMERIC.has(c.kind) ? t("totals") : formatCell(table.totals?.[c.key] ?? null, c.kind, locale)}
                          </span>
                        </TableCell>
                      ))}
                    </TableRow>
                  </TableFooter>
                )}
              </Table>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
