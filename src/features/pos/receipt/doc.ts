import type { PaperWidth } from "@/lib/print-settings";
import type { ReceiptData } from "./receipt-data";
import type { ReturnRow } from "../offline/db";
import type { LocalShiftTotals } from "../offline/shift-totals";

// Everything the till prints, as data. A job is turned into a PrintDoc once (build-doc.ts); the
// screen preview, the browser print fallback (doc-view.tsx) and the thermal raster (raster.ts)
// all draw that same document, so they can't drift apart.

export type ReturnReceiptData = {
  orgName: string;
  storeName: string;
  storePhone: string | null;
  registerName: string;
  ret: ReturnRow;
};

/** X (mid-shift, nothing closed) or Z (end of shift, with the count) report. */
export type ShiftReportData = {
  kind: "x" | "z";
  /** Z only: {STORE}-{REGISTER}-Z{seq}. */
  zNumber?: string | null;
  orgName: string;
  storeName: string;
  registerName: string;
  cashierName: string | null;
  openedAt: string;
  printedAt: string;
  totals: LocalShiftTotals;
  counted: number | null;
  approvedByName: string | null;
  pendingApproval: boolean;
};

/** A pay-in, pay-out or expense slip: kept in the drawer (or with the supplier's receipt). */
export type CashSlipData = {
  orgName: string;
  storeName: string;
  registerName: string;
  kind: "pay_in" | "pay_out" | "expense";
  amount: number;
  reason: string;
  memberName: string | null;
  approverName: string | null;
  at: string;
  /** The movement's key, so a slip can be matched to its row on /shifts. */
  ref: string;
};

export type TestPageData = { orgName: string; storeName: string; registerName: string; at: string };

/** A sale receipt (no `kind`), a return receipt, an X/Z shift report, a cash slip or the printer test page. */
export type PrintJob =
  | ReceiptData
  | { kind: "return"; data: ReturnReceiptData }
  | { kind: "shift"; data: ShiftReportData }
  | { kind: "cash"; data: CashSlipData }
  | { kind: "test"; data: TestPageData };

export type PrintJobKind = "sale" | "return" | "shift" | "cash" | "test";

export function jobKind(job: PrintJob): PrintJobKind {
  return "kind" in job ? job.kind : "sale";
}

/** What the cashier sees in the reprint queue: the receipt / report number where there is one. */
export function jobLabel(job: PrintJob): string {
  if (!("kind" in job)) return job.receiptNumber;
  if (job.kind === "return") return job.data.ret.serverReceiptNumber ?? job.data.ret.receiptNumber;
  if (job.kind === "shift") return job.data.zNumber ?? job.data.kind.toUpperCase();
  if (job.kind === "cash") return job.data.ref.slice(0, 8).toUpperCase();
  return "";
}

/** CSS px at 12 px body text; the raster scales them to printer dots. */
export type TextSize = 10 | 12 | 14 | 15 | 16;

export type Block =
  | { type: "text"; text: string; align: "start" | "center"; size?: TextSize; bold?: boolean; ltr?: boolean }
  /** A label at the start edge and a value at the end edge. */
  | { type: "row"; start: string; end: string; size?: TextSize; bold?: boolean; endLtr?: boolean }
  | { type: "rule" }
  | { type: "space"; mm: number }
  | { type: "image"; src: string }
  | { type: "barcode"; value: string }
  /** A line to sign on, with its caption underneath. */
  | { type: "signature"; label: string }
  /** Test page: a bar across the full printable width with a mark at each edge. */
  | { type: "ruler" };

export type PrintDoc = { width: PaperWidth; dir: "rtl" | "ltr"; blocks: Block[] };
