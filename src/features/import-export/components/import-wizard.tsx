"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { CheckCircle2Icon, DownloadIcon, FileSpreadsheetIcon, Loader2Icon, UploadIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { MAX_IMPORT_ROWS, type ProductColumn, type RawRow } from "../columns";
import { commitImport, previewImport, type ImportPreview, type ImportResult } from "../actions";
import { parseImportFile } from "../parse";
import { downloadErrorReport, downloadTemplate } from "../spreadsheet";
import type { RowError } from "../validate";

const MAX_TABLE_ROWS = 200;

type Loaded = {
  fileName: string;
  rows: RawRow[];
  missingColumns: ProductColumn[];
  unknownColumns: string[];
  preview: ImportPreview;
};

export function ImportWizard({ storeName }: { storeName: string }) {
  const t = useTranslations("import");
  const tProducts = useTranslations("products");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  const rtl = locale === "ar";
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"reading" | "checking" | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [errorsOnly, setErrorsOnly] = useState(true);
  const [committing, startCommit] = useTransition();
  const n = (v: number) => formatNumber(v, locale);

  /** Translates a row error: "products.xxx" keys live in the products namespace. */
  const describe = (e: RowError) => {
    const values = { ...e.values, ...(e.values?.row ? { row: n(Number(e.values.row)) } : {}) };
    const text = e.key.startsWith("products.")
      ? tProducts(`errors.${e.key.slice("products.".length)}` as "errors.priceInvalid", values)
      : t(`errors.${e.key}` as "errors.nameArRequired", values);
    return e.column ? `${e.column}: ${text}` : text;
  };

  async function onFile(file: File) {
    setResult(null);
    setLoaded(null);
    setBusy("reading");
    try {
      const parsed = await parseImportFile(file);
      setBusy("checking");
      // The server re-validates everything and checks against the database.
      const res = await previewImport(parsed.rows, parsed.missingColumns);
      if (!res.ok) {
        toast.error(tCommon(res.error === "forbidden" ? "forbidden" : "unexpectedError"));
        return;
      }
      setLoaded({ fileName: file.name, ...parsed, preview: res.data });
      setErrorsOnly(res.data.summary.errors > 0);
    } catch {
      toast.error(t("errors.unreadable"));
    } finally {
      setBusy(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  const errorsByRow = useMemo(() => {
    const map = new Map<number, string>();
    for (const r of loaded?.preview.rows ?? []) if (r.errors.length) map.set(r.row, r.errors.map(describe).join(" · "));
    return map;
    // describe only depends on translations, stable for a given locale
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, locale]);

  function confirm() {
    if (!loaded) return;
    startCommit(async () => {
      const res = await commitImport(loaded.rows, loaded.missingColumns);
      if (res.ok) {
        setResult(res.data);
        setLoaded(null);
      } else if (res.error === "hasErrors" || res.error === "conflict" || res.error === "noStore") {
        toast.error(t(`errors.${res.error}`));
      } else {
        toast.error(tCommon(res.error === "forbidden" ? "forbidden" : "unexpectedError"));
      }
    });
  }

  if (result) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardContent className="flex flex-col items-center gap-4 py-8 text-center">
          <CheckCircle2Icon className="size-12 text-emerald-600" />
          <h2 className="text-xl font-semibold">{t("done")}</h2>
          <p className="text-muted-foreground">
            {t("doneSummary", {
              createdProducts: n(result.created_products),
              createdVariants: n(result.created_variants),
              updated: n(result.updated_variants),
              categories: n(result.created_categories),
            })}
          </p>
          <div className="flex gap-2">
            <Button asChild>
              <Link href="/products">{t("viewProducts")}</Link>
            </Button>
            <Button variant="outline" onClick={() => setResult(null)}>
              {t("anotherFile")}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const preview = loaded?.preview;
  const fileError = preview?.fileErrors[0];
  const summary = preview?.summary;
  const visibleRows = (preview?.rows ?? []).filter((r) => !errorsOnly || r.status === "error").slice(0, MAX_TABLE_ROWS);
  const nameOf = (row: number) => loaded?.rows.find((r) => r.row === row)?.cells.name_ar ?? "";

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("step1")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <Button variant="outline" onClick={() => downloadTemplate(rtl)}>
              <DownloadIcon />
              {t("downloadTemplate")}
            </Button>
            <p className="text-xs text-muted-foreground">{t("stockNote", { store: storeName })}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t("step2")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
            />
            <Button disabled={!!busy || committing} onClick={() => inputRef.current?.click()}>
              {busy ? <Loader2Icon className="animate-spin" /> : <UploadIcon />}
              {busy === "reading" ? t("reading") : busy === "checking" ? t("checking") : t("chooseFile")}
            </Button>
            <p className="text-xs text-muted-foreground">{t("dropHint", { max: n(MAX_IMPORT_ROWS) })}</p>
          </CardContent>
        </Card>
      </div>

      {loaded && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <FileSpreadsheetIcon className="size-5" />
              <span dir="ltr">{loaded.fileName}</span>
            </CardTitle>
            {summary && !fileError && (
              <div className="flex flex-wrap gap-2">
                {summary.errors > 0 && (
                  <Button variant="outline" size="sm" onClick={() => downloadErrorReport(loaded.rows, errorsByRow, rtl)}>
                    <DownloadIcon />
                    {t("downloadErrors")}
                  </Button>
                )}
                <Button size="sm" disabled={summary.errors > 0 || committing} onClick={confirm}>
                  {committing && <Loader2Icon className="animate-spin" />}
                  {committing ? t("importing") : t("confirm")}
                </Button>
              </div>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {fileError ? (
              <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
                {t(`errors.${fileError}` as "errors.noRows", { max: n(MAX_IMPORT_ROWS) })}
              </p>
            ) : (
              summary && (
                <>
                  <p className="font-medium">
                    {t("summary", { create: n(summary.create), update: n(summary.update), errors: n(summary.errors) })}
                  </p>
                  {summary.newCategories.length > 0 && (
                    <p className="text-sm text-muted-foreground">{t("newCategories", { names: summary.newCategories.join("، ") })}</p>
                  )}
                  {summary.stockIgnored > 0 && (
                    <p className="text-sm text-muted-foreground">{t("stockIgnored", { count: n(summary.stockIgnored) })}</p>
                  )}
                  {loaded.unknownColumns.length > 0 && (
                    <p className="text-sm text-muted-foreground">{t("unknownColumns", { names: loaded.unknownColumns.join(", ") })}</p>
                  )}
                  {summary.errors > 0 && <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">{t("fixAndRetry")}</p>}
                  <div className="flex gap-2">
                    <Button variant={errorsOnly ? "secondary" : "ghost"} size="sm" disabled={summary.errors === 0} onClick={() => setErrorsOnly(true)}>
                      {t("showErrorsOnly")}
                    </Button>
                    <Button variant={errorsOnly ? "ghost" : "secondary"} size="sm" onClick={() => setErrorsOnly(false)}>
                      {t("showAll")}
                    </Button>
                  </div>
                  <div className="rounded-lg border">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-16">{t("colRow")}</TableHead>
                          <TableHead className="w-24">{t("colStatus")}</TableHead>
                          <TableHead>{t("colName")}</TableHead>
                          <TableHead>{t("colErrors")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleRows.map((r) => (
                          <TableRow key={r.row} className={r.status === "error" ? "bg-destructive/5" : undefined}>
                            <TableCell className="tabular-nums">{n(r.row)}</TableCell>
                            <TableCell>
                              <Badge variant={r.status === "error" ? "destructive" : r.status === "update" ? "secondary" : "outline"}>
                                {t(r.status === "create" ? "statusCreate" : r.status === "update" ? "statusUpdate" : "statusError")}
                              </Badge>
                            </TableCell>
                            <TableCell className="max-w-48 truncate">{nameOf(r.row)}</TableCell>
                            <TableCell className="text-sm text-destructive">
                              <ul className="flex flex-col gap-0.5">
                                {r.errors.map((e, i) => (
                                  <li key={i}>{describe(e)}</li>
                                ))}
                              </ul>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {(errorsOnly ? summary.errors : preview!.rows.length) > MAX_TABLE_ROWS && (
                    <p className="text-xs text-muted-foreground">{t("showingFirst", { count: n(MAX_TABLE_ROWS) })}</p>
                  )}
                </>
              )
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
