// One spec per report table: it drives the screen, the Excel export and the print view.
// Rows hold raw values (piasters, grams, basis points); formatting happens at the edge.

export type ColumnKind =
  | "text"
  | "egp" // piasters
  | "grams" // shown and exported in kg
  | "count"
  | "percent" // basis points (1846 = 18.46%)
  | "change" // basis points, signed, coloured
  | "date" // YYYY-MM-DD
  | "datetime"; // ISO timestamp, shown in Cairo time

export type ReportColumn = { key: string; label: string; kind: ColumnKind; /** Shown under the value. */ subKey?: string };

export type ReportCell = string | number | null;
export type ReportRow = Record<string, ReportCell>;

export type ReportTable = {
  id: string;
  title?: string;
  columns: ReportColumn[];
  rows: ReportRow[];
  /** A totals row (same keys), printed and exported last. */
  totals?: ReportRow | null;
  /** Shown when there is no row. */
  empty: string;
  /** e.g. "Top 500 of 1,234". */
  note?: string | null;
  /** Row link: a URL per row, read from this key. */
  hrefKey?: string;
};

export type Kpi = {
  label: string;
  kind: ColumnKind;
  value: number | null;
  /** Comparison period value, when there is one. */
  previous?: number | null;
  /** Lower is better (refunds, discounts): the change is coloured the other way. */
  inverse?: boolean;
};

/** Everything the page header, export and print need. */
export type ReportMeta = {
  title: string;
  fileName: string;
  /** Lines printed under the title: org, branch, period, filters, comparison. */
  lines: string[];
  /** Warnings printed and exported (unsynced data, lines without cost). */
  warnings: string[];
};
