import type { Locale } from "@/i18n/config";
import { code128Encodable } from "@/lib/code128";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import type { PrintSettings } from "@/lib/print-settings";
import { formatQuantity } from "@/lib/quantity";
import type { Block, CashSlipData, PrintDoc, PrintJob, ReturnReceiptData, ShiftReportData, TestPageData } from "./doc";
import type { ReceiptData } from "./receipt-data";

/** Messages under "pos" (useTranslations("pos") in the app, the JSON files in tests). */
export type PosT = (key: string, values?: Record<string, string>) => string;

type Ctx = { t: PosT; locale: Locale; settings: PrintSettings };

const METHODS = ["cash", "card", "instapay", "wallet", "exchange"] as const;

/** Amount without the currency sign, for receipt columns. */
function amount(piasters: number, locale: Locale) {
  return formatNumber(piasters / 100, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function when(iso: string, locale: Locale) {
  return formatDateTime(iso, locale, { dateStyle: "short", timeStyle: "short" });
}

const rule: Block = { type: "rule" };
const center = (text: string, extra: Partial<Extract<Block, { type: "text" }>> = {}): Block => ({ type: "text", text, align: "center", ...extra });
const start = (text: string, extra: Partial<Extract<Block, { type: "text" }>> = {}): Block => ({ type: "text", text, align: "start", ...extra });
const row = (a: string, b: string, extra: Partial<Extract<Block, { type: "row" }>> = {}): Block => ({ type: "row", start: a, end: b, ...extra });
const lines = (text: string, make: (line: string) => Block): Block[] =>
  text.split("\n").map((l) => l.trim()).filter(Boolean).map(make);

function head({ settings }: Ctx, orgName: string, storeName: string): Block[] {
  const blocks: Block[] = [];
  if (settings.showLogo && settings.logo) blocks.push({ type: "image", src: settings.logo }, { type: "space", mm: 1 });
  blocks.push(center(orgName, { size: 15, bold: true }), center(storeName));
  return blocks;
}

function barcode(value: string): Block[] {
  return code128Encodable(value) ? [{ type: "space", mm: 2 }, { type: "barcode", value }] : [];
}

function sale(c: Ctx, d: ReceiptData): Block[] {
  const { t, locale, settings } = c;
  const b: Block[] = head(c, d.orgName, d.storeName);
  if (d.storeAddress) b.push(center(d.storeAddress));
  if (d.storePhone) b.push(center(d.storePhone, { ltr: true }));
  if (d.header) b.push({ type: "space", mm: 1 }, ...lines(d.header, (l) => center(l)));
  b.push(rule);
  if (d.voided) b.push(center(t("receipt.voided"), { size: 14, bold: true }));
  b.push(row(t("receipt.number"), d.receiptNumber, { endLtr: true }));
  if (d.completedAt) b.push(row(t("receipt.date"), when(d.completedAt, locale)));
  if (d.registerName || d.sellerName) b.push(row(t("receipt.cashier"), [d.registerName, d.sellerName].filter(Boolean).join(" · ")));
  if (d.customer) b.push(row(t("receipt.customer"), [d.customer.name, d.customer.phone].filter(Boolean).join(" ")));
  b.push(rule);
  for (const l of d.lines) {
    b.push(start(l.name, { bold: true }));
    const per = l.sellBy === "weight" ? ` / ${t("receipt.perKg")}` : "";
    b.push(row(`${formatQuantity(l.quantity, l.sellBy, locale)} × ${amount(l.unitPrice, locale)}${per}`, amount(l.gross, locale)));
    if (l.discount > 0) b.push(row(t("receipt.discount"), `−${amount(l.discount, locale)}`, { endLtr: true }));
  }
  b.push(rule, row(t("receipt.subtotal"), amount(d.subtotal, locale)));
  if (d.discountTotal > 0) b.push(row(t("receipt.discountTotal"), `−${amount(d.discountTotal, locale)}`, { endLtr: true }));
  if (d.taxTotal > 0) b.push(row(t("receipt.tax"), amount(d.taxTotal, locale)));
  b.push(row(t("receipt.total"), formatEgp(d.total, locale), { size: 16, bold: true }));
  for (const p of d.payments) {
    b.push(row(t(`methods.${p.method}`) + (p.reference ? ` (${p.reference})` : ""), amount(p.tendered ?? p.amount, locale)));
  }
  if (d.changeDue > 0) b.push(row(t("receipt.change"), amount(d.changeDue, locale), { bold: true }));
  b.push(rule, ...lines(settings.footer || d.footer || t("receipt.thanks"), (l) => center(l)));
  // Scanned back at the till for a return.
  b.push(...barcode(d.receiptNumber));
  return b;
}

function returned(c: Ctx, d: ReturnReceiptData): Block[] {
  const { t, locale } = c;
  const r = d.ret;
  const number = r.serverReceiptNumber ?? r.receiptNumber;
  const b: Block[] = head(c, d.orgName, d.storeName);
  if (d.storePhone) b.push(center(d.storePhone, { ltr: true }));
  b.push(
    { type: "space", mm: 1 },
    center(r.kind === "exchange" ? t("returnReceipt.exchangeTitle") : t("returnReceipt.title"), { size: 14, bold: true }),
    rule,
    row(t("returnReceipt.number"), number, { endLtr: true }),
    row(t("returnReceipt.original"), r.originalReceiptNumber ?? t("returnReceipt.noReceipt"), { endLtr: !!r.originalReceiptNumber }),
    row(t("returnReceipt.date"), when(r.createdAt, locale)),
    row(t("returnReceipt.cashier"), [d.registerName, r.memberName].filter(Boolean).join(" · ")),
    rule,
  );
  for (const l of r.lines) {
    b.push(start(l.name + (l.disposition === "damaged" ? ` (${t("returnReceipt.damaged")})` : ""), { bold: true }));
    b.push(row(formatQuantity(l.quantity, l.sellBy, locale), `−${amount(l.amount, locale)}`, { endLtr: true }));
  }
  b.push(rule, row(t("returnReceipt.total"), formatEgp(r.total, locale), { size: 16, bold: true }));
  for (const f of r.refunds) b.push(row(t(`methods.${f.method}`), amount(f.amount, locale)));
  if (r.approverName) b.push(start(t("returnReceipt.approvedBy", { name: r.approverName })));
  b.push(...barcode(number));
  return b;
}

function shift(c: Ctx, d: ShiftReportData): Block[] {
  const { t, locale } = c;
  const tt = d.totals;
  const variance = d.counted === null ? null : d.counted - tt.expected;
  const b: Block[] = head(c, d.orgName, d.storeName);
  b.push({ type: "space", mm: 1 }, center(d.kind === "x" ? t("shiftReport.xTitle") : t("shiftReport.zTitle"), { size: 14, bold: true }));
  if (d.zNumber) b.push(center(d.zNumber, { bold: true, ltr: true }));
  b.push(
    rule,
    row(t("shiftReport.register"), d.registerName),
    row(t("shiftReport.cashier"), d.cashierName ?? "—"),
    row(t("shiftReport.opened"), when(d.openedAt, locale)),
    row(t("shiftReport.printed"), when(d.printedAt, locale)),
    rule,
    row(t("shiftReport.sales", { count: String(tt.salesCount) }), amount(tt.salesTotal, locale)),
    row(t("shiftReport.returns", { count: String(tt.returnsCount) }), `−${amount(tt.returnsTotal, locale)}`, { endLtr: true }),
  );
  if (tt.discountTotal > 0) b.push(row(t("shiftReport.discounts"), `−${amount(tt.discountTotal, locale)}`, { endLtr: true }));
  b.push(rule);
  for (const m of METHODS) if (tt.salesByMethod[m]) b.push(row(t(`methods.${m}`), amount(tt.salesByMethod[m], locale)));
  b.push(
    rule,
    row(t("shiftReport.opening"), amount(tt.openingCash, locale), { endLtr: true }),
    row(t("shiftReport.cashSales"), `+${amount(tt.cashSales, locale)}`, { endLtr: true }),
    row(t("shiftReport.cashRefunds"), `−${amount(tt.cashRefunds, locale)}`, { endLtr: true }),
    row(t("shiftReport.payIns"), `+${amount(tt.payIns, locale)}`, { endLtr: true }),
    row(t("shiftReport.payOuts"), `−${amount(tt.payOuts + tt.expenses, locale)}`, { endLtr: true }),
    row(t("shiftReport.expected"), formatEgp(tt.expected, locale), { bold: true }),
  );
  if (d.counted !== null && variance !== null) {
    const side = variance === 0 ? "" : ` ${variance > 0 ? t("shiftReport.over") : t("shiftReport.short")}`;
    b.push(
      row(t("shiftReport.counted"), formatEgp(d.counted, locale)),
      row(t("shiftReport.variance"), `${amount(variance, locale)}${side}`, { size: 14, bold: true }),
    );
    if (d.approvedByName) b.push(start(t("shiftReport.approvedBy", { name: d.approvedByName })));
    if (d.pendingApproval) b.push(start(t("shiftReport.pendingApproval"), { bold: true }));
  }
  b.push(
    rule,
    start(
      t("shiftReport.events", {
        voids: String(tt.events.void_line + tt.events.void_cart),
        noSale: String(tt.events.no_sale),
        overrides: String(tt.events.price_override),
      }),
    ),
  );
  if (tt.unsynced > 0) b.push({ type: "space", mm: 1 }, center(t("shiftReport.unsynced", { count: String(tt.unsynced) }), { bold: true }));
  return b;
}

function cash(c: Ctx, d: CashSlipData): Block[] {
  const { t, locale } = c;
  const b: Block[] = head(c, d.orgName, d.storeName);
  b.push(
    { type: "space", mm: 1 },
    center(t("cashSlip.title", { kind: t(`cash.kinds.${d.kind}`) }), { size: 14, bold: true }),
    rule,
    row(t("cashSlip.amount"), formatEgp(d.amount, locale), { size: 16, bold: true }),
    row(t("cashSlip.reason"), d.reason),
    row(t("cashSlip.date"), when(d.at, locale)),
    row(t("cashSlip.by"), [d.registerName, d.memberName].filter(Boolean).join(" · ")),
  );
  if (d.approverName) b.push(row(t("cashSlip.approvedBy"), d.approverName));
  b.push({ type: "signature", label: t("cashSlip.signature") }, center(d.ref.slice(0, 8).toUpperCase(), { size: 10, ltr: true }));
  return b;
}

/** The printer test page: shows clipping (ruler), Arabic shaping, Latin, digits, sizes, the logo and a barcode. */
function test(c: Ctx, d: TestPageData): Block[] {
  const { t, locale, settings } = c;
  const b: Block[] = head(c, d.orgName, d.storeName);
  b.push(
    { type: "space", mm: 1 },
    center(t("printer.test.title"), { size: 14, bold: true }),
    rule,
    { type: "ruler" },
    center(t("printer.test.width", { mm: String(settings.paperWidth) })),
    rule,
    start("اختبار الحروف العربية: لوز، فستق، كاجو، قهوة", { bold: true }),
    start("Latin letters: almonds, pistachio, coffee", { ltr: true }),
    row("0123456789", formatEgp(123456, locale)),
    row(t("printer.test.register"), d.registerName),
    row(t("printer.test.date"), when(d.at, locale)),
    row(t("printer.test.total"), formatEgp(98765, locale), { size: 16, bold: true }),
    rule,
    center(t("printer.test.ok")),
    ...barcode("TEST-R1-000001"),
  );
  return b;
}

export function buildDoc(job: PrintJob, t: PosT, locale: Locale, settings: PrintSettings): PrintDoc {
  const c: Ctx = { t, locale, settings };
  const blocks = !("kind" in job)
    ? sale(c, job)
    : job.kind === "return"
      ? returned(c, job.data)
      : job.kind === "shift"
        ? shift(c, job.data)
        : job.kind === "cash"
          ? cash(c, job.data)
          : test(c, job.data);
  return { width: settings.paperWidth, dir: locale === "ar" ? "rtl" : "ltr", blocks };
}
