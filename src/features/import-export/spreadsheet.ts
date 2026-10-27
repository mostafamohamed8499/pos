import writeXlsxFile from "write-excel-file/browser";
import { COLUMN_HELP, PRODUCT_COLUMNS, TEMPLATE_EXAMPLES, type RawRow } from "./columns";

// Browser-side .xlsx generation (template and error report). Nothing leaves the device.

const header = PRODUCT_COLUMNS.map((c) => ({ value: c, fontWeight: "bold" as const }));
const widths = PRODUCT_COLUMNS.map((c) => ({ width: c.startsWith("name") || c.startsWith("variant") ? 24 : 14 }));

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadTemplate(rightToLeft: boolean) {
  const products = [header, ...TEMPLATE_EXAMPLES.map((ex) => PRODUCT_COLUMNS.map((c) => ex[c] ?? null))];
  const instructions = [
    [{ value: "column", fontWeight: "bold" as const }, { value: "الشرح", fontWeight: "bold" as const }, { value: "Description", fontWeight: "bold" as const }],
    ...COLUMN_HELP.map(([column, ar, en]) => [column, ar, en]),
  ];
  const blob = await writeXlsxFile([
    { data: products, sheet: "products", columns: widths, stickyRowsCount: 1, rightToLeft },
    { data: instructions, sheet: "instructions", columns: [{ width: 14 }, { width: 70 }, { width: 70 }], rightToLeft },
  ]).toBlob();
  download(blob, "products-template.xlsx");
}

/** Original rows plus an "errors" column, so the file can be fixed and re-uploaded. */
export async function downloadErrorReport(
  rows: RawRow[],
  errorsByRow: Map<number, string>,
  rightToLeft: boolean,
) {
  const data = [
    [...header, { value: "errors", fontWeight: "bold" as const }],
    ...rows.map((r) => [...PRODUCT_COLUMNS.map((c) => r.cells[c] ?? null), errorsByRow.get(r.row) ?? null]),
  ];
  const blob = await writeXlsxFile(data, {
    sheet: "products",
    columns: [...widths, { width: 60 }],
    stickyRowsCount: 1,
    rightToLeft,
  }).toBlob();
  download(blob, "products-import-errors.xlsx");
}
