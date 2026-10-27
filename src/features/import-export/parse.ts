import Papa from "papaparse";
import { readSheet } from "read-excel-file/browser";
import { PRODUCT_COLUMNS, REQUIRED_COLUMNS, type ProductColumn, type RawRow } from "./columns";

export type ParsedFile = {
  rows: RawRow[];
  missingColumns: ProductColumn[];
  unknownColumns: string[];
};

type CellValue = string | number | boolean | Date | null | undefined;

const known = new Set<string>(PRODUCT_COLUMNS);
const CODE_COLUMNS = new Set(["barcode", "sku"]);

/** Reads an .xlsx or .csv file in the browser into raw string cells. Nothing is uploaded. */
export async function parseImportFile(file: File): Promise<ParsedFile> {
  const table = file.name.toLowerCase().endsWith(".csv") ? await readCsv(file) : ((await readSheet(file)) as CellValue[][]);
  return toRows(table);
}

/** Excel on Arabic Windows saves "CSV" as Windows-1256, not UTF-8. Detect and decode it. */
async function readCsv(file: File): Promise<string[][]> {
  const bytes = await file.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(bytes);
  if (text.includes("\uFFFD")) text = new TextDecoder("windows-1256").decode(bytes);
  const result = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), { skipEmptyLines: false });
  return result.data.map((row) => row.map((c) => (c ?? "").toString()));
}

function cellToString(value: CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    // Avoid float noise from Excel (e.g. 85.5 stored as 85.499999...).
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function toRows(table: CellValue[][]): ParsedFile {
  const header = (table[0] ?? []).map((h) => cellToString(h).trim().toLowerCase());
  const index = new Map<ProductColumn, number>();
  const unknownColumns: string[] = [];
  header.forEach((h, i) => {
    if (!h) return;
    if (known.has(h)) index.set(h as ProductColumn, i);
    else unknownColumns.push(h);
  });
  const missingColumns = REQUIRED_COLUMNS.filter((c) => !index.has(c));

  const rows: RawRow[] = [];
  table.slice(1).forEach((cells, i) => {
    if (cells.every((c) => !cellToString(c).trim())) return; // skip blank lines
    const row: RawRow = { row: i + 2, cells: {} };
    for (const [column, at] of index) {
      const raw = cells[at];
      const value = cellToString(raw).trim();
      if (!value) continue;
      row.cells[column] = value;
      if (typeof raw === "number" && CODE_COLUMNS.has(column)) {
        (row.numeric ??= []).push(column as "barcode" | "sku");
      }
    }
    rows.push(row);
  });
  return { rows, missingColumns, unknownColumns };
}
