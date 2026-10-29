import type { OutboxRow, PosDb } from "./db";
import { setMeta } from "./db";
import { pullAll } from "./pull";
import type { Outcome, Transport } from "./transport";

// The sync loop of one till. Only the tab holding the register's Web Lock runs it.
//
// PUSH sends the outbox oldest first, one row at a time:
//   answered OK (or replayed)  → done
//   no answer / server busy    → back to pending with backoff; the cycle stops so order is kept
//   session expired            → one token refresh, else pause until the cashier signs in
//   refused (an error key)     → failed; a sale is reported to the server (managers see it there)
//                                and retried every 10 minutes; the cycle carries on with the next row
// A row left "syncing" by a closed tab is sent again: same client_uuid, so the server replays it.
// PULL then refreshes catalog, stock, members and held orders; HEARTBEAT tells the server how
// far behind this till is (the owner's stale-register alert).

export const FAILED_RETRY_MS = 10 * 60_000;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export type SyncState = {
  /** Last contact with the server worked. */
  online: boolean;
  running: boolean;
  /** The session expired and couldn't be refreshed: sales keep queuing until someone signs in. */
  authExpired: boolean;
  /** Another device took this register (claim_register force). */
  evicted: boolean;
  lastSyncAt: string | null;
};

export function backoffMs(attempts: number, random = Math.random): number {
  const base = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

type Clock = { now: () => number };

export class SyncEngine {
  state: SyncState = { online: true, running: false, authExpired: false, evicted: false, lastSyncAt: null };
  private listeners = new Set<(s: SyncState) => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private recovered = false;

  constructor(
    private db: PosDb,
    private transport: Transport,
    private ctx: { registerId: string; deviceId: string; appVersion: string },
    private clock: Clock = { now: () => Date.now() },
  ) {}

  subscribe(fn: (s: SyncState) => void) {
    this.listeners.add(fn);
    fn(this.state);
    return () => void this.listeners.delete(fn);
  }

  private set(patch: Partial<SyncState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }

  start(intervalMs = 30_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.run(), intervalMs);
    void this.run();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.kickTimer = null;
    this.retryTimer = null;
  }

  /** After no answer, run again when the head of the queue's backoff ends (not only on the timer). */
  private async scheduleRetry() {
    if (!this.timer) return; // not started (tests drive run() by hand)
    const head = await this.db.outbox.where("status").equals("pending").first();
    if (!head) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.run();
    }, Math.max(500, head.nextAttemptAt - this.clock.now()));
  }

  /** Soon after a local write (debounced, so a burst of changes goes in one cycle). */
  kick(delayMs = 200) {
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.run();
    }, delayMs);
  }

  /** One full cycle; concurrent calls share it (and ask for one more run after). */
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      this.set({ running: true });
      try {
        do {
          this.again = false;
          await this.cycle();
        } while (this.again);
      } finally {
        this.running = null;
        this.set({ running: false });
      }
    })();
    return this.running;
  }

  /** Rows a closed tab left mid-send go back to pending (sent again, replayed by the server). */
  async recover() {
    await this.db.transaction("rw", [this.db.outbox, this.db.sales], async () => {
      const stuck = await this.db.outbox.where("status").equals("syncing").toArray();
      for (const row of stuck) await this.db.outbox.update(row.seq!, { status: "pending" });
    });
    this.recovered = true;
  }

  private async cycle() {
    if (!this.recovered) await this.recover();
    const pushed = await this.push();
    if (pushed === "network") {
      await this.scheduleRetry();
      return this.set({ online: false });
    }
    if (pushed === "auth") return this.set({ authExpired: true });
    await this.retryFailed();
    const pulled = await pullAll(this.db, this.transport, this.ctx.registerId);
    if (!pulled.ok) {
      if (pulled.kind === "auth") return this.set({ authExpired: true });
      if (pulled.kind === "network") return this.set({ online: false });
    }
    await this.heartbeat();
    await this.prune();
    await setMeta(this.db, "lastPushAt", new Date(this.clock.now()).toISOString());
    this.set({ online: true, authExpired: false, lastSyncAt: new Date(this.clock.now()).toISOString() });
  }

  private async push(): Promise<"ok" | "network" | "auth"> {
    for (;;) {
      // Equal index values come back in primary-key order: the oldest pending row.
      const row = await this.db.outbox.where("status").equals("pending").first();
      if (!row) return "ok";
      if (row.nextAttemptAt > this.clock.now()) return "network"; // still backing off: keep the order
      const res = await this.send(row);
      if (res === "stop") return "network";
      if (res === "auth") return "auth";
    }
  }

  private async retryFailed() {
    // A sale a manager has since fixed on the server (retry_sync_failure) comes back as replayed.
    const due = (await this.db.outbox.where("status").equals("failed").toArray()).filter(
      (r) => r.nextAttemptAt <= this.clock.now() && (r.kind === "sale" || r.kind === "open_shift"),
    );
    for (const row of due) {
      if ((await this.send(row)) !== "next") return;
    }
  }

  /** Sends one row and records the answer. "next" = carry on, "stop" = no answer, "auth" = signed out. */
  private async send(row: OutboxRow, refreshed = false): Promise<"next" | "stop" | "auth"> {
    const wasFailed = row.status === "failed";
    await this.db.outbox.update(row.seq!, { status: "syncing" });
    const res = await this.call(row);
    const now = this.clock.now();

    if (res.ok) {
      await this.applyDone(row, res.data);
      return "next";
    }
    if (res.kind === "auth") {
      if (!refreshed && (await this.transport.refreshSession())) return this.send(row, true);
      await this.db.outbox.update(row.seq!, { status: wasFailed ? "failed" : "pending" });
      return "auth";
    }
    if (res.kind === "network" || res.kind === "transient") {
      const attempts = row.attempts + 1;
      await this.db.outbox.update(row.seq!, {
        status: wasFailed ? "failed" : "pending",
        attempts,
        nextAttemptAt: now + (wasFailed ? FAILED_RETRY_MS : backoffMs(attempts)),
        lastError: { hint: res.kind, detail: res.detail, at: new Date(now).toISOString() },
      });
      return "stop";
    }
    if (row.kind !== "sale" && row.kind !== "open_shift") {
      await this.applyRejected(row, res.hint, res.detail);
      return "next";
    }
    // Refused for good: park it as failed, tell the server (sales), and go on with the next row.
    await this.db.transaction("rw", [this.db.outbox, this.db.sales], async () => {
      await this.db.outbox.update(row.seq!, {
        status: "failed",
        attempts: row.attempts + 1,
        nextAttemptAt: now + FAILED_RETRY_MS,
        lastError: { hint: res.hint, detail: res.detail, at: new Date(now).toISOString() },
      });
      if (row.kind === "sale") await this.db.sales.update(row.ref, { syncStatus: "failed" });
    });
    if (row.kind === "sale") await this.transport.reportFailure(row.payload, res.hint, res.detail);
    return "next";
  }

  private async call(row: OutboxRow): Promise<Outcome<unknown>> {
    const p = row.payload;
    switch (row.kind) {
      case "sale":
        return this.transport.completeOrder(p);
      case "open_shift":
        return this.transport.openShift(p as { registerId: string; openingCash: number; clientUuid: string; shiftId: string });
      case "customer":
        return this.transport.addCustomer(p as { id: string; orgId: string; name: string; phone: string | null });
      case "held_save":
      case "held_update": {
        const res =
          row.kind === "held_save"
            ? await this.transport.saveHeld(p)
            : await this.transport.updateHeld(p, p.action as "resume" | "discard");
        // The RPC answers {ok: false, reason} for a stale or refused change: final, not retried.
        if (res.ok && !res.data.ok) return { ok: false, kind: "permanent", hint: res.data.reason ?? "conflict", detail: null };
        return res;
      }
    }
  }

  private async applyDone(row: OutboxRow, data: unknown) {
    const db = this.db;
    await db.transaction("rw", [db.outbox, db.sales, db.held, db.config, db.customers], async () => {
      await db.outbox.update(row.seq!, { status: "done", result: (data ?? null) as Record<string, unknown> | null, lastError: null });
      if (row.kind === "sale") {
        const r = data as { receipt_number: string };
        await db.sales.update(row.ref, { syncStatus: "done", serverReceiptNumber: r.receipt_number });
      } else if (row.kind === "held_save" || row.kind === "held_update") {
        const version = (data as { version?: number }).version;
        const held = await db.held.get(row.ref);
        if (held && version && held.version < version) await db.held.update(row.ref, { version });
      } else if (row.kind === "open_shift") {
        // Another shift was already open on this register: queued sales move onto it.
        const shiftId = data as string;
        const config = await db.config.get("register");
        if (config?.shift?.id === row.ref) await db.config.put({ ...config, shift: { ...config.shift, id: shiftId, pending: false } });
        if (shiftId !== row.ref) await this.rewritePending("shift_id", row.ref, shiftId);
      } else if (row.kind === "customer") {
        // A customer with this phone was already on file: queued sales use that one.
        const id = (data as { id: string }).id;
        if (id !== row.ref) {
          await db.customers.delete(row.ref);
          await this.rewritePending("customer_id", row.ref, id);
        } else {
          await db.customers.update(row.ref, { pending: false });
        }
      }
    });
  }

  /**
   * A held-order change the server refused (stale version, not the owner, already sold) or a
   * customer it wouldn't save. The till's copy gives way: the next pull brings the server's held
   * order; sales queued with the refused customer go without one.
   */
  private async applyRejected(row: OutboxRow, hint: string | null, detail: string | null) {
    const db = this.db;
    await db.transaction("rw", [db.outbox, db.sales, db.customers, db.meta], async () => {
      await db.outbox.update(row.seq!, {
        status: "done",
        result: { rejected: hint },
        lastError: { hint, detail, at: new Date(this.clock.now()).toISOString() },
      });
      if (row.kind === "customer") {
        await db.customers.delete(row.ref);
        await this.rewritePending("customer_id", row.ref, null);
      } else {
        // Pull held orders again from the start so the server's copy replaces ours.
        await setMeta(db, "pullCursor", "0");
      }
    });
  }

  /** Points queued, never-sent sales at the server's id (shift_id is not in the request hash). */
  private async rewritePending(field: "shift_id" | "customer_id", from: string, to: string | null) {
    const rows = await this.db.outbox.where("status").equals("pending").toArray();
    for (const r of rows) {
      if (r.kind === "sale" && r.payload[field] === from) {
        await this.db.outbox.update(r.seq!, { payload: { ...r.payload, [field]: to } });
      }
    }
    if (field === "customer_id") {
      await this.db.sales.toCollection().modify((s) => {
        if (s.cart.customer?.id === from) s.cart = { ...s.cart, customer: to ? { ...s.cart.customer, id: to } : null };
      });
    }
  }

  /** Synced history kept for receipts and reprints: outbox rows 7 days, sales 30 days. */
  private async prune() {
    const now = this.clock.now();
    const week = new Date(now - 7 * 86_400_000).toISOString();
    const month = new Date(now - 30 * 86_400_000).toISOString();
    await this.db.outbox.where("status").equals("done").filter((r) => r.createdAt < week).delete();
    await this.db.sales.where("syncStatus").equals("done").filter((s) => s.createdAt < month).delete();
    await this.db.held.where("status").anyOf("sold", "discarded").filter((h) => h.parkedAt < month).delete();
  }

  private async heartbeat() {
    const open = await this.db.outbox.where("status").anyOf("pending", "syncing").toArray();
    const failed = await this.db.outbox.where("status").equals("failed").count();
    const res = await this.transport.heartbeat({
      registerId: this.ctx.registerId,
      deviceId: this.ctx.deviceId,
      pending: open.length,
      failed,
      oldestPending: open[0]?.createdAt ?? null,
      appVersion: this.ctx.appVersion,
    });
    if (res.ok) this.set({ evicted: !res.data.ok && res.data.reason === "evicted" });
  }
}
