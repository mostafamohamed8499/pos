import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { PosDb } from "@/features/pos/offline/db";
import { buildDoc, type PosT } from "@/features/pos/receipt/build-doc";
import type { Block, CashSlipData, PrintJob } from "@/features/pos/receipt/doc";
import { jobKind, jobLabel } from "@/features/pos/receipt/doc";
import { PrintManager, type PrintEvent } from "@/features/pos/receipt/print-manager";
import { layout, wrapText, type Measure } from "@/features/pos/receipt/raster";
import type { ReceiptData } from "@/features/pos/receipt/receipt-data";
import { PrintError, type PrinterTransport, type PrintFailure } from "@/features/pos/receipt/usb-transport";
import {
  BAND_ROWS,
  concat,
  cut,
  drawerKick,
  feed,
  init,
  isStatusByte,
  printerProblem,
  raster,
  receiptBytes,
  statusQuery,
  toBitmap,
  type Bitmap,
} from "@/lib/escpos";
import { DEFAULT_PRINT_SETTINGS, parsePrintSettings, printSettingsSchema, printSettingsToRow, type PrintSettings } from "@/lib/print-settings";
import ar from "@/messages/ar.json";
import en from "@/messages/en.json";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function translator(messages: typeof ar): PosT {
  return (key, values = {}) => {
    const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages.pos);
    if (typeof text !== "string") throw new Error(`missing message pos.${key}`);
    return text.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? `{${name}}`);
  };
}
const tAr = translator(ar);
const tEn = translator(en as typeof ar);

const SALE: ReceiptData = {
  orgName: "محمصة النخبة",
  storeName: "فرع المعادي",
  storePhone: "01000000000",
  storeAddress: "9 شارع النصر",
  header: null,
  footer: "تذييل الفرع",
  receiptNumber: "MAADI-R1-000123",
  completedAt: "2026-11-11T10:00:00.000Z",
  registerName: "R1",
  sellerName: "منى",
  customer: null,
  voided: false,
  lines: [
    { name: "لوز محمص", sellBy: "weight", quantity: 250, unitPrice: 48000, gross: 12000, discount: 1000, lineTotal: 11000 },
    { name: "مياه", sellBy: "unit", quantity: 2, unitPrice: 500, gross: 1000, discount: 0, lineTotal: 1000 },
  ],
  subtotal: 13000,
  discountTotal: 1000,
  taxTotal: 0,
  total: 12000,
  payments: [{ method: "cash", amount: 12000, tendered: 20000, reference: null }],
  changeDue: 8000,
};

const SLIP: CashSlipData = {
  orgName: "Org", storeName: "Maadi", registerName: "R1", kind: "pay_out", amount: 200, reason: "Transport",
  memberName: "Mona", approverName: null, at: "2026-11-11T10:00:00.000Z", ref: "abcdef12-0000-4000-8000-000000000000",
};

const texts = (blocks: Block[]) =>
  blocks.flatMap((b) => (b.type === "text" ? [b.text] : b.type === "row" ? [b.start, b.end] : b.type === "signature" ? [b.label] : []));

function solid(width: number, height: number): Bitmap {
  return { width, height, data: new Uint8Array(Math.ceil(width / 8) * height).fill(0xff) };
}

// ---------------------------------------------------------------------------
// ESC/POS bytes
// ---------------------------------------------------------------------------
describe("escpos", () => {
  it("basic commands", () => {
    expect([...init()]).toEqual([0x1b, 0x40]);
    expect([...cut()]).toEqual([0x1d, 0x56, 0x42, 0x00]);
    expect([...feed(5)]).toEqual([0x1b, 0x64, 5]);
    expect([...statusQuery(4)]).toEqual([0x10, 0x04, 4]);
  });

  it("drawer kick: pin and pulse (2 ms units, clamped to one byte)", () => {
    expect([...drawerKick(2, 100)]).toEqual([0x1b, 0x70, 0, 50, 250]);
    expect([...drawerKick(5, 200)]).toEqual([0x1b, 0x70, 1, 100, 250]);
    expect(drawerKick(2, 5000)[3]).toBe(255);
    expect(drawerKick(2, 0)[3]).toBe(1);
  });

  it("thresholds pixels: dark and opaque is a dot, MSB first, rows padded", () => {
    // 10 px wide, 2 rows: row 0 has px 0 and 9 black; row 1 is transparent black (paper shows through).
    const rgba = new Uint8ClampedArray(10 * 2 * 4).fill(255);
    for (const x of [0, 9]) rgba.set([0, 0, 0, 255], x * 4);
    for (let x = 0; x < 10; x++) rgba.set([0, 0, 0, 0], (10 + x) * 4);
    const b = toBitmap(rgba, 10, 2);
    expect([...b.data]).toEqual([0b10000000, 0b01000000, 0, 0]);
  });

  it("raster: GS v 0 header per band, little-endian sizes, bands of at most BAND_ROWS", () => {
    const b = solid(576, BAND_ROWS + 10);
    const out = raster(b);
    expect([...out.slice(0, 8)]).toEqual([0x1d, 0x76, 0x30, 0, 72, 0, BAND_ROWS, 0]);
    const second = 8 + 72 * BAND_ROWS;
    expect([...out.slice(second, second + 8)]).toEqual([0x1d, 0x76, 0x30, 0, 72, 0, 10, 0]);
    expect(out.length).toBe(b.data.length + 16);
    // 58 mm: 48 bytes per row; a tall image needs two size bytes per band only for the row count.
    expect([...raster(solid(384, 1)).slice(0, 8)]).toEqual([0x1d, 0x76, 0x30, 0, 48, 0, 1, 0]);
  });

  it("a receipt: reset, image, then cut (or a feed without a cutter)", () => {
    const b = solid(8, 1);
    expect([...receiptBytes(b, true)]).toEqual([0x1b, 0x40, 0x1d, 0x76, 0x30, 0, 1, 0, 1, 0, 0xff, 0x1d, 0x56, 0x42, 0]);
    expect([...receiptBytes(b, false).slice(-3)]).toEqual([0x1b, 0x64, 5]);
    expect(concat(init(), cut()).length).toBe(6);
  });

  it("status bytes", () => {
    expect(isStatusByte(0x12)).toBe(true);
    expect(isStatusByte(0x00)).toBe(false);
    expect(isStatusByte(0xff)).toBe(false);
    expect(printerProblem(0x12, 0x12)).toBeNull();
    expect(printerProblem(0x12, 0x72)).toBe("paper_out");
    expect(printerProblem(0x16, 0x12)).toBe("cover_open");
    expect(printerProblem(0x32, null)).toBe("paper_out");
    expect(printerProblem(0x52, null)).toBe("error");
    // Garbage from a printer that doesn't speak status is not a problem report.
    expect(printerProblem(0xff, 0x00)).toBeNull();
    expect(printerProblem(null, null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
describe("print settings", () => {
  it("fills defaults and ignores junk", () => {
    expect(parsePrintSettings(undefined)).toEqual(DEFAULT_PRINT_SETTINGS);
    expect(parsePrintSettings({ paper_width: 72, copies: 9, drawer_pin: 3, drawer_pulse_ms: 9999, logo: "http://x", footer: "  " })).toEqual({
      ...DEFAULT_PRINT_SETTINGS,
      drawerPulseMs: 500,
    });
  });

  it("round-trips through the database shape, which the action's schema accepts", () => {
    const s: PrintSettings = {
      paperWidth: 58, autoCut: false, copies: 2, drawerEnabled: true, drawerPin: 5, drawerPulseMs: 200,
      showLogo: true, logo: "data:image/png;base64,iVBORw0KGgo=", footer: "شكرا",
    };
    const row = printSettingsToRow(s);
    expect(printSettingsSchema.safeParse(row).success).toBe(true);
    expect(parsePrintSettings(row)).toEqual(s);
    expect(printSettingsSchema.safeParse({ ...row, copies: 4 }).success).toBe(false);
    expect(printSettingsSchema.safeParse({ ...row, logo: "data:image/svg+xml;base64,AAAA" }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The document every output draws
// ---------------------------------------------------------------------------
describe("print documents", () => {
  it("a sale receipt in Arabic: right-to-left, Western digits, barcode of the receipt number", () => {
    const doc = buildDoc(SALE, tAr, "ar", DEFAULT_PRINT_SETTINGS);
    expect(doc.width).toBe(80);
    expect(doc.dir).toBe("rtl");
    const all = texts(doc.blocks);
    expect(all).toContain("محمصة النخبة");
    expect(all).toContain("MAADI-R1-000123");
    expect(all).toContain("لوز محمص");
    expect(all.join(" ")).not.toMatch(/[٠-٩۰-۹]/);
    expect(all).toContain("تذييل الفرع");
    expect(doc.blocks.at(-1)).toEqual({ type: "barcode", value: "MAADI-R1-000123" });
    // Total row is the big one.
    expect(doc.blocks.find((b) => b.type === "row" && b.size === 16)).toMatchObject({ start: tAr("receipt.total"), bold: true });
    // Tendered cash and the change.
    expect(all).toContain("200.00");
    expect(all).toContain("80.00");
  });

  it("the register's footer and logo override the branch's; 58 mm follows the settings", () => {
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    const doc = buildDoc(SALE, tEn, "en", { ...DEFAULT_PRINT_SETTINGS, paperWidth: 58, footer: "Line one\nLine two", logo });
    expect(doc.width).toBe(58);
    expect(doc.dir).toBe("ltr");
    expect(doc.blocks[0]).toEqual({ type: "image", src: logo });
    const all = texts(doc.blocks);
    expect(all).toContain("Line one");
    expect(all).toContain("Line two");
    expect(all).not.toContain("تذييل الفرع");
    // Logo turned off: not printed.
    expect(buildDoc(SALE, tEn, "en", { ...DEFAULT_PRINT_SETTINGS, logo, showLogo: false }).blocks[0].type).toBe("text");
  });

  it("a cash slip keeps its title, reason and signature line", () => {
    const doc = buildDoc({ kind: "cash", data: SLIP }, tEn, "en", DEFAULT_PRINT_SETTINGS);
    const all = texts(doc.blocks);
    expect(all).toContain("Pay out SLIP");
    expect(all).toContain("Transport");
    expect(all).toContain("Signature");
    expect(all).toContain("ABCDEF12");
  });

  it("the test page shows the paper width and a ruler", () => {
    const doc = buildDoc({ kind: "test", data: { orgName: "Org", storeName: "Maadi", registerName: "R1", at: SLIP.at } }, tAr, "ar", {
      ...DEFAULT_PRINT_SETTINGS,
      paperWidth: 58,
    });
    expect(doc.blocks.some((b) => b.type === "ruler")).toBe(true);
    expect(texts(doc.blocks).join(" ")).toContain("58");
  });

  it("job kinds and queue labels", () => {
    expect(jobKind(SALE)).toBe("sale");
    expect(jobLabel(SALE)).toBe("MAADI-R1-000123");
    expect(jobKind({ kind: "cash", data: SLIP })).toBe("cash");
    expect(jobLabel({ kind: "cash", data: SLIP })).toBe("ABCDEF12");
  });
});

// ---------------------------------------------------------------------------
// Layout in printer dots (a fixed-width measurer: 10 dots per character)
// ---------------------------------------------------------------------------
describe("raster layout", () => {
  const measure: Measure = (text) => text.length * 10;

  it("wraps on spaces and breaks a word that is wider than the line", () => {
    expect(wrapText("aaa bbb ccc", "f", 70, measure)).toEqual(["aaa bbb", "ccc"]);
    expect(wrapText("abcdefghij", "f", 40, measure)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("", "f", 40, measure)).toEqual([""]);
  });

  it("80 mm is 576 dots, 58 mm is 384; nothing is drawn outside the paper", () => {
    for (const [width, dots] of [[80, 576], [58, 384]] as const) {
      const doc = buildDoc(SALE, tAr, "ar", { ...DEFAULT_PRINT_SETTINGS, paperWidth: width });
      const plan = layout(doc, measure, "sans");
      expect(plan.width).toBe(dots);
      expect(plan.width % 8).toBe(0);
      for (const op of plan.ops) {
        if (op.kind === "rect") {
          expect(op.x).toBeGreaterThanOrEqual(0);
          expect(op.x + op.w).toBeLessThanOrEqual(dots);
          expect(op.y + op.h).toBeLessThanOrEqual(plan.height);
        } else if (op.kind === "text") {
          expect(op.x).toBeGreaterThan(0);
          expect(op.x).toBeLessThan(dots);
          expect(op.y).toBeLessThan(plan.height);
        }
      }
    }
  });

  it("right-to-left: labels start at the right edge, values end at the left; Latin values keep their own direction", () => {
    const plan = layout({ width: 80, dir: "rtl", blocks: [{ type: "row", start: "الإجمالي", end: "R1-000123", endLtr: true }] }, measure, "sans");
    const [label, value] = plan.ops.filter((o) => o.kind === "text");
    expect(label).toMatchObject({ align: "right", direction: "rtl", x: 568 });
    expect(value).toMatchObject({ align: "left", direction: "ltr", x: 8 });
    const ltr = layout({ width: 80, dir: "ltr", blocks: [{ type: "row", start: "Total", end: "5" }] }, measure, "sans");
    expect(ltr.ops[0]).toMatchObject({ align: "left" });
    expect(ltr.ops[1]).toMatchObject({ align: "right" });
  });

  it("a row too long for one line wraps instead of overlapping", () => {
    const one = layout({ width: 58, dir: "ltr", blocks: [{ type: "row", start: "Reason", end: "ok" }] }, measure, "sans");
    const long = layout({ width: 58, dir: "ltr", blocks: [{ type: "row", start: "Reason", end: "x".repeat(40) }] }, measure, "sans");
    expect(one.ops.filter((o) => o.kind === "text")).toHaveLength(2);
    expect(new Set(long.ops.map((o) => o.y)).size).toBeGreaterThan(1);
    expect(long.height).toBeGreaterThan(one.height);
  });

  it("a typical receipt number gets bars of at least 2 dots on 58 mm (1-dot bars scan badly)", () => {
    const bars = (width: 58 | 80) =>
      layout({ width, dir: "ltr", blocks: [{ type: "barcode", value: "MAADI-R1-000123" }] }, measure, "sans").ops.filter((o) => o.kind === "rect");
    expect(Math.min(...bars(58).map((b) => (b.kind === "rect" ? b.w : 0)))).toBe(2);
    expect(Math.min(...bars(80).map((b) => (b.kind === "rect" ? b.w : 0)))).toBe(3);
  });

  it("barcode bars are whole dots and fit both paper widths", () => {
    for (const width of [80, 58] as const) {
      const plan = layout({ width, dir: "ltr", blocks: [{ type: "barcode", value: "MAADI-R1-000123" }] }, measure, "sans");
      const bars = plan.ops.filter((o) => o.kind === "rect");
      expect(bars.length).toBeGreaterThan(40);
      for (const bar of bars) {
        expect(Number.isInteger(bar.x) && Number.isInteger(bar.w)).toBe(true);
        expect(bar.x).toBeGreaterThanOrEqual(0);
        expect(bar.x + bar.w).toBeLessThanOrEqual(plan.width);
      }
    }
  });

  it("a logo wider than the paper is scaled down and centred", () => {
    const plan = layout({ width: 58, dir: "ltr", blocks: [{ type: "image", src: "logo" }] }, measure, "sans", { logo: { width: 736, height: 200 } });
    expect(plan.ops[0]).toMatchObject({ kind: "image", w: 368, h: 100, x: 8 });
  });
});

// ---------------------------------------------------------------------------
// Print manager: queue, drawer, copies (a fake printer)
// ---------------------------------------------------------------------------
class FakePrinter implements PrinterTransport {
  selected = true;
  connected = true;
  failWith: PrintFailure | null = null;
  problem: "paper_out" | "cover_open" | null | "unknown" = "unknown";
  writes: Uint8Array[] = [];
  async write(data: Uint8Array) {
    if (this.failWith) throw new PrintError(this.failWith);
    this.writes.push(data);
  }
  async status() {
    return this.problem;
  }
}

const KICK = [0x1b, 0x40, 0x1b, 0x70, 0, 50, 250];
const isKick = (w: Uint8Array) => w.length === KICK.length && KICK.every((b, i) => w[i] === b);
const isImage = (w: Uint8Array) => w[2] === 0x1d && w[3] === 0x76;

describe("print manager", () => {
  let db: PosDb;
  let printer: FakePrinter;
  let events: PrintEvent[];
  let browser: PrintJob[];
  let settings: PrintSettings;
  let manager: PrintManager;
  let n = 0;

  beforeEach(() => {
    db = new PosDb(`pos-print-test-${++n}`);
    printer = new FakePrinter();
    events = [];
    browser = [];
    settings = { ...DEFAULT_PRINT_SETTINGS };
    manager = new PrintManager({
      db,
      transport: printer,
      settings: () => settings,
      rasterize: async () => solid(8, 1),
      browserPrint: async (job) => void browser.push(job),
      onEvent: (e) => events.push(e),
      uuid: () => `job-${events.length}-${Math.random()}`,
    });
  });

  it("a cash sale: the drawer kick goes first, then the receipt, cut at the end", async () => {
    await manager.print(SALE, { drawer: true });
    expect(printer.writes).toHaveLength(2);
    expect(isKick(printer.writes[0])).toBe(true);
    expect(isImage(printer.writes[1])).toBe(true);
    expect([...printer.writes[1].slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0]);
    expect(await db.printJobs.count()).toBe(0);
    expect(events).toEqual([{ type: "printed", label: "MAADI-R1-000123" }]);
  });

  it("no drawer option, no kick; a card sale just prints", async () => {
    await manager.print(SALE);
    expect(printer.writes).toHaveLength(1);
    expect(isImage(printer.writes[0])).toBe(true);
  });

  it("copies apply to receipts, not to slips or reports", async () => {
    settings.copies = 3;
    await manager.print(SALE);
    await manager.print({ kind: "cash", data: SLIP });
    expect(printer.writes).toHaveLength(4);
  });

  it("the drawer follows its pin and pulse, and stays shut when turned off", async () => {
    settings.drawerPin = 5;
    settings.drawerPulseMs = 200;
    expect(await manager.openDrawer()).toBe("opened");
    expect([...printer.writes[0]]).toEqual([0x1b, 0x40, 0x1b, 0x70, 1, 100, 250]);
    settings.drawerEnabled = false;
    expect(await manager.openDrawer()).toBe("none");
    expect(printer.writes).toHaveLength(1);
  });

  it("printer off: print() still resolves, the job is queued with its reason, and a retry prints it", async () => {
    printer.failWith = "not_connected";
    await expect(manager.print(SALE, { drawer: true })).resolves.toBeUndefined();
    const [row] = await db.printJobs.toArray();
    expect(row).toMatchObject({ kind: "sale", label: "MAADI-R1-000123", reason: "not_connected", copies: 1 });
    expect(events.map((e) => e.type)).toEqual(["drawer_failed", "print_failed"]);
    expect(events[1]).toMatchObject({ queued: 1, kind: "sale" });

    // Still off: the job stays, with the newer reason.
    printer.failWith = "timeout";
    expect(await manager.retry(row.id)).toBe(false);
    expect((await db.printJobs.get(row.id))?.reason).toBe("timeout");

    printer.failWith = null;
    expect(await manager.retry(row.id)).toBe(true);
    expect(await db.printJobs.count()).toBe(0);
    // A queued receipt is printed without opening the drawer again.
    expect(printer.writes).toHaveLength(1);
    expect(isImage(printer.writes[0])).toBe(true);
  });

  it("out of paper is caught before anything is sent", async () => {
    printer.problem = "paper_out";
    await manager.print(SALE);
    expect(printer.writes).toHaveLength(0);
    expect((await db.printJobs.toArray())[0].reason).toBe("paper_out");
  });

  it("a receipt the printer accepted is never re-queued by a later status (it would print twice)", async () => {
    let asked = 0;
    printer.status = async () => (asked++ === 0 ? null : "paper_out");
    await manager.print(SALE);
    expect(printer.writes).toHaveLength(1);
    expect(await db.printJobs.count()).toBe(0);
  });

  it("a printer that hangs forever: the job is queued by the watchdog and later jobs still run", async () => {
    manager.configure({ jobTimeoutMs: 30 });
    const real = printer.write.bind(printer);
    let hang = true;
    printer.write = (data) => (hang ? new Promise<void>(() => {}) : real(data));
    await manager.print(SALE, { drawer: true });
    expect((await db.printJobs.toArray()).map((r) => r.reason)).toEqual(["timeout"]);
    expect(events.map((e) => e.type)).toEqual(["drawer_failed", "print_failed"]);
    // Status that never answers is bounded the same way.
    printer.status = () => new Promise(() => {});
    await manager.print({ ...SALE, receiptNumber: "MAADI-R1-000124" });
    expect(await db.printJobs.count()).toBe(2);
    // The printer recovers: the queue drains and the drawer works.
    hang = false;
    printer.status = async () => "unknown";
    expect(await manager.retryAll()).toBe(2);
    expect(await manager.openDrawer()).toBe("opened");
  });

  it("a receipt that can't be drawn is queued, not thrown", async () => {
    manager.configure({ rasterize: async () => Promise.reject(new Error("canvas")) });
    await manager.print(SALE);
    expect((await db.printJobs.toArray())[0].reason).toBe("render");
  });

  it("jobs print in the order they were asked for, also after a failure", async () => {
    const order: string[] = [];
    manager.configure({
      rasterize: async (job) => {
        order.push(jobLabel(job));
        if (order.length === 1) await new Promise((r) => setTimeout(r, 20));
        return solid(8, 1);
      },
    });
    const first = manager.print(SALE);
    const second = manager.print({ ...SALE, receiptNumber: "MAADI-R1-000124" });
    await Promise.all([first, second]);
    expect(order).toEqual(["MAADI-R1-000123", "MAADI-R1-000124"]);
  });

  it("retryAll stops at the first failure and keeps the rest", async () => {
    printer.failWith = "not_connected";
    await manager.print(SALE);
    await manager.print({ ...SALE, receiptNumber: "MAADI-R1-000124" });
    expect(await db.printJobs.count()).toBe(2);
    printer.failWith = null;
    expect(await manager.retryAll()).toBe(2);
    expect(await db.printJobs.count()).toBe(0);
  });

  it("a queued job can go to the browser dialog or be dismissed", async () => {
    printer.failWith = "not_connected";
    await manager.print(SALE);
    await manager.print({ kind: "cash", data: SLIP });
    const [a, b] = await db.printJobs.orderBy("createdAt").toArray();
    await manager.printWithBrowser(a.id);
    expect(browser).toHaveLength(1);
    await manager.dismiss(b.id);
    expect(await db.printJobs.count()).toBe(0);
  });

  it("no USB printer chosen: the browser prints, nothing is queued, and there is no drawer", async () => {
    printer.selected = false;
    await manager.print(SALE, { drawer: true });
    expect(browser).toEqual([SALE]);
    expect(printer.writes).toHaveLength(0);
    expect(await db.printJobs.count()).toBe(0);
    expect(await manager.openDrawer()).toBe("none");
  });

  it("old queued printouts are dropped after a week", async () => {
    printer.failWith = "not_connected";
    await manager.print(SALE);
    const [row] = await db.printJobs.toArray();
    await db.printJobs.update(row.id, { createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    await manager.print({ ...SALE, receiptNumber: "MAADI-R1-000124" });
    await manager.prune();
    expect((await db.printJobs.toArray()).map((r) => r.label)).toEqual(["MAADI-R1-000124"]);
  });
});
