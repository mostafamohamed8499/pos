import { concat, drawerKick, init, receiptBytes, type Bitmap } from "@/lib/escpos";
import type { PrintSettings } from "@/lib/print-settings";
import type { PosDb, PrintJobRow } from "../offline/db";
import { jobKind, jobLabel, type PrintJob, type PrintJobKind } from "./doc";
import { PrintError, type PrinterTransport, type PrintFailure } from "./usb-transport";

/**
 * Everything the till prints goes through here, one job at a time and never on the sale's path:
 * the sale is already in the outbox when print() is called, and print() never rejects.
 *
 * With a USB printer chosen for the register: ESC/POS raster, the drawer kick, and a reprint queue
 * (Dexie `printJobs`) for anything the printer didn't take. Without one: the browser print dialog.
 */

export type DrawerResult = "opened" | "failed" | "none";

export type PrintEvent =
  | { type: "print_failed"; reason: PrintFailure; label: string; kind: PrintJobKind; queued: number }
  | { type: "drawer_failed"; reason: PrintFailure }
  | { type: "printed"; label: string };

export type PrintOptions = {
  /** Open the cash drawer first (a cash sale, a cash refund, a cash movement). */
  drawer?: boolean;
};

/** What the sell screen prints through. */
export interface ReceiptPrinter {
  /** Resolves when the job was printed, queued for reprint, or handed to the browser. Never rejects. */
  print(job: PrintJob, options?: PrintOptions): Promise<void>;
  /** "none": no drawer on this register (browser printing, or the drawer is turned off). */
  openDrawer(): Promise<DrawerResult>;
}

export type PrintManagerDeps = {
  db: PosDb;
  transport: PrinterTransport;
  settings: () => PrintSettings;
  /** PrintJob → printer dots (canvas in the browser). */
  rasterize: (job: PrintJob) => Promise<Bitmap>;
  /** The browser print dialog. */
  browserPrint: (job: PrintJob) => Promise<void>;
  onEvent?: (event: PrintEvent) => void;
  now?: () => Date;
  uuid?: () => string;
  jobTimeoutMs?: number;
};

/** Longest one job (all copies) or one drawer kick may take before it counts as failed. */
export const JOB_TIMEOUT_MS = 45_000;

/** Queued printouts older than this are dropped (the sale itself is in the receipts list for 30 days). */
export const PRINT_QUEUE_DAYS = 7;

function reasonOf(e: unknown): PrintFailure {
  return e instanceof PrintError ? e.reason : "error";
}

export class PrintManager implements ReceiptPrinter {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private deps: PrintManagerDeps) {}

  /** What changes while the till runs (settings from a pull, the language): swapped in, the queue keeps going. */
  configure(patch: Partial<Omit<PrintManagerDeps, "db" | "transport">>) {
    this.deps = { ...this.deps, ...patch };
  }

  /** Thermal printing is on for this register (a printer was chosen), whether or not it is reachable now. */
  get usb() {
    return this.deps.transport.selected;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    // The next job never waits for this one longer than the watchdog: a printer that hangs in a
    // way no timeout below catches must not freeze every later receipt and drawer kick.
    const ms = this.deps.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    this.chain = Promise.race([run.catch(() => {}), new Promise((resolve) => setTimeout(resolve, ms))]);
    return run;
  }

  /** `work`, or a PrintError("timeout") after the watchdog (the work itself is abandoned, not cancelled). */
  private bounded<T>(work: Promise<T>): Promise<T> {
    const ms = this.deps.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new PrintError("timeout")), ms);
      work.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  private copiesFor(job: PrintJob) {
    const kind = jobKind(job);
    return kind === "sale" || kind === "return" ? this.deps.settings().copies : 1;
  }

  /** Sends one job to the printer; throws PrintError when it did not (certainly) print. */
  private send(job: PrintJob, copies: number) {
    return this.bounded(this.sendNow(job, copies));
  }

  private async sendNow(job: PrintJob, copies: number) {
    const { transport, settings } = this.deps;
    const before = await this.safeStatus();
    if (before && before !== "unknown") throw new PrintError(before);
    let bitmap: Bitmap;
    try {
      bitmap = await this.deps.rasterize(job);
    } catch {
      throw new PrintError("render");
    }
    const bytes = receiptBytes(bitmap, settings().autoCut);
    for (let i = 0; i < copies; i++) await transport.write(bytes);
    // No check afterwards: status is answered at once, before the buffered image has printed, so it
    // can't tell that the roll ended inside this receipt, and re-queueing on it would print twice.
  }

  private async safeStatus() {
    if (!this.deps.transport.connected) return null;
    try {
      return await this.deps.transport.status();
    } catch {
      return "unknown" as const;
    }
  }

  private async kick(): Promise<DrawerResult> {
    const s = this.deps.settings();
    if (!this.usb || !s.drawerEnabled) return "none";
    try {
      await this.bounded(this.deps.transport.write(concat(init(), drawerKick(s.drawerPin, s.drawerPulseMs))));
      return "opened";
    } catch (e) {
      this.deps.onEvent?.({ type: "drawer_failed", reason: reasonOf(e) });
      return "failed";
    }
  }

  openDrawer(): Promise<DrawerResult> {
    return this.serial(() => this.kick());
  }

  print(job: PrintJob, options: PrintOptions = {}): Promise<void> {
    return this.serial(async () => {
      try {
        // The drawer first: the cashier needs it while the receipt is still printing.
        if (options.drawer) await this.kick();
        if (!this.usb) {
          // Not awaited: the dialog stays open as long as the cashier leaves it, and must not hold the next job.
          void this.deps.browserPrint(job).catch(() => {});
          return;
        }
        const copies = this.copiesFor(job);
        try {
          await this.send(job, copies);
          this.deps.onEvent?.({ type: "printed", label: jobLabel(job) });
        } catch (e) {
          await this.enqueue(job, copies, reasonOf(e));
        }
      } catch {
        // Printing must never surface as an error to the sale.
      }
    });
  }

  private async enqueue(job: PrintJob, copies: number, reason: PrintFailure) {
    const row: PrintJobRow = {
      id: (this.deps.uuid ?? (() => crypto.randomUUID()))(),
      job,
      kind: jobKind(job),
      label: jobLabel(job),
      copies,
      reason,
      createdAt: (this.deps.now?.() ?? new Date()).toISOString(),
    };
    let queued = 1;
    try {
      await this.deps.db.printJobs.put(row);
      queued = await this.deps.db.printJobs.count();
    } catch {
      // Storage refused: the warning still shows; the receipt can be reprinted from the receipts list.
    }
    this.deps.onEvent?.({ type: "print_failed", reason, label: row.label, kind: row.kind, queued });
  }

  /** Prints a queued job again. True when it printed (and left the queue). */
  retry(id: string): Promise<boolean> {
    return this.serial(async () => {
      const row = await this.deps.db.printJobs.get(id);
      if (!row) return false;
      try {
        await this.send(row.job, row.copies);
        await this.deps.db.printJobs.delete(id);
        this.deps.onEvent?.({ type: "printed", label: row.label });
        return true;
      } catch (e) {
        const reason = reasonOf(e);
        await this.deps.db.printJobs.update(id, { reason }).catch(() => {});
        this.deps.onEvent?.({ type: "print_failed", reason, label: row.label, kind: row.kind, queued: await this.deps.db.printJobs.count().catch(() => 1) });
        return false;
      }
    });
  }

  /** Every queued job, oldest first, stopping at the first failure (the printer is still not ready). */
  async retryAll(): Promise<number> {
    const rows = await this.deps.db.printJobs.orderBy("createdAt").toArray();
    let printed = 0;
    for (const row of rows) {
      if (!(await this.retry(row.id))) break;
      printed++;
    }
    return printed;
  }

  /** A queued job through the browser dialog instead (one copy); it leaves the queue. */
  printWithBrowser(id: string): Promise<void> {
    return this.serial(async () => {
      const row = await this.deps.db.printJobs.get(id);
      if (!row) return;
      await this.deps.db.printJobs.delete(id);
      void this.deps.browserPrint(row.job).catch(() => {});
    });
  }

  async dismiss(id: string) {
    await this.deps.db.printJobs.delete(id);
  }

  async prune() {
    const limit = new Date((this.deps.now?.() ?? new Date()).getTime() - PRINT_QUEUE_DAYS * 86_400_000).toISOString();
    await this.deps.db.printJobs.where("createdAt").below(limit).delete().catch(() => {});
  }
}
