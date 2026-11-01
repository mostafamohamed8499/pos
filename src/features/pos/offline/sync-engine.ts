import type { HeldRow, OutboxRow, PosDb } from "./db";
import { REPORTED_KINDS, setMeta } from "./db";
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
/** A server error with no key that keeps coming back is treated as a refusal after this many tries. */
const MAX_TRANSIENT_ATTEMPTS = 30;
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
  private stopped = false;
  /** Push only (no pull, no heartbeat): the device lost its register but still owes the server its sales. */
  private pushOnly = false;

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

  start(intervalMs = 30_000, { pushOnly = false }: { pushOnly?: boolean } = {}) {
    this.pushOnly = pushOnly;
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => void this.run(), intervalMs);
    void this.run();
  }

  stop() {
    // A cycle already running stops between rows (another tab may be taking over the register).
    this.stopped = true;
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

  /** Rows a closed tab (or a crash) left mid-send go back to pending (sent again, replayed by the server). */
  async recover() {
    await this.db.outbox.where("status").equals("syncing").modify({ status: "pending" });
  }

  private async cycle() {
    // Only one cycle runs per engine, so any "syncing" row here was left by a tab or send that died.
    await this.recover();
    const pushed = await this.push();
    if (pushed === "network") {
      await this.scheduleRetry();
      return this.set({ online: false });
    }
    if (pushed === "auth") return this.set({ authExpired: true });
    await this.retryFailed();
    await this.uploadPhotos();
    if (this.pushOnly) return this.set({ online: true, authExpired: false, lastSyncAt: new Date(this.clock.now()).toISOString() });
    const pulled = await pullAll(this.db, this.transport, this.ctx.registerId);
    if (!pulled.ok) {
      if (pulled.kind === "auth") return this.set({ authExpired: true });
      if (pulled.kind === "network") return this.set({ online: false });
    }
    // The pull may have brought the shift that was already open on the server.
    const config = await this.db.config.get("register");
    if (config?.shift && !config.shift.pending) {
      await this.db.transaction("rw", [this.db.outbox, this.db.sales, this.db.returns, this.db.cashMovements, this.db.events], () =>
        this.rescueRefusedShifts(config.shift!.id),
      );
    }
    await this.heartbeat();
    await this.prune();
    await setMeta(this.db, "lastPushAt", new Date(this.clock.now()).toISOString());
    this.set({ online: true, authExpired: false, lastSyncAt: new Date(this.clock.now()).toISOString() });
  }

  private async push(): Promise<"ok" | "network" | "auth"> {
    for (;;) {
      if (this.stopped) return "network";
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
      (r) => r.nextAttemptAt <= this.clock.now() && REPORTED_KINDS.includes(r.kind),
    );
    for (const row of due) {
      if (this.stopped || (await this.send(row)) !== "next") return;
    }
  }

  /** Sends one row and records the answer. "next" = carry on, "stop" = no answer, "auth" = signed out. */
  private async send(row: OutboxRow, refreshed = false): Promise<"next" | "stop" | "auth"> {
    const wasFailed = row.status === "failed";
    await this.db.outbox.update(row.seq!, { status: "syncing" });
    let res: Outcome<unknown>;
    try {
      res = await this.call(row);
      if (res.ok) {
        await this.applyDone(row, res.data);
        return "next";
      }
    } catch {
      // Something local broke mid-send (storage, a bug): the row goes back as it was and the cycle stops.
      await this.db.outbox.update(row.seq!, { status: wasFailed ? "failed" : "pending" }).catch(() => {});
      return "stop";
    }
    const now = this.clock.now();
    if (res.kind === "auth") {
      if (!refreshed && (await this.transport.refreshSession())) return this.send(row, true);
      await this.db.outbox.update(row.seq!, { status: wasFailed ? "failed" : "pending" });
      return "auth";
    }
    // Only server errors count toward giving up, never "no answer" (a long offline day is fine). A
    // shift, customer or held change refused by a bare SQL code (not one of our keys) is never dropped.
    const coded = res.kind === "permanent" && !!res.hint && /^([0-9A-Z]{5}|PGRST\d+)$/.test(res.hint);
    const serverErrors = (row.serverErrors ?? 0) + (res.kind === "transient" || coded ? 1 : 0);
    const keep =
      res.kind === "network" ||
      (res.kind === "transient" && serverErrors < MAX_TRANSIENT_ATTEMPTS) ||
      (coded && !REPORTED_KINDS.includes(row.kind));
    if (keep) {
      const attempts = row.attempts + 1;
      await this.db.outbox.update(row.seq!, {
        status: wasFailed ? "failed" : "pending",
        serverErrors,
        attempts,
        nextAttemptAt: now + (wasFailed ? FAILED_RETRY_MS : backoffMs(attempts)),
        lastError: { hint: res.kind, detail: res.detail, at: new Date(now).toISOString() },
      });
      return "stop";
    }
    if (!REPORTED_KINDS.includes(row.kind)) {
      await this.applyRejected(row, res.hint, res.detail);
      return "next";
    }
    // Refused for good (a sale, return, close, cash movement or drawer event): park it as failed,
    // tell the server, and go on with the next row. It is never dropped.
    await this.db.transaction("rw", [this.db.outbox, this.db.sales, this.db.returns, this.db.cashMovements], async () => {
      await this.db.outbox.update(row.seq!, {
        status: "failed",
        attempts: row.attempts + 1,
        nextAttemptAt: now + FAILED_RETRY_MS,
        lastError: { hint: res.hint, detail: res.detail, at: new Date(now).toISOString() },
      });
      await this.setStatus(row, "failed");
    });
    // The server keeps a copy managers can retry or close; then this till no longer holds sign-out for it.
    const reported = await this.transport.reportFailure(row.payload, res.hint, res.detail, row.kind);
    if (reported.ok) await this.db.outbox.update(row.seq!, { reported: true });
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
      case "close_shift":
        return this.transport.closeShift(p);
      case "cash_movement":
        return this.transport.recordCashMovement(p);
      case "return":
        return this.transport.completeReturn(p);
      case "exchange":
        return this.transport.completeExchange(p);
      case "pos_events":
        return this.transport.recordPosEvents(p);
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
    await db.transaction("rw", [db.outbox, db.sales, db.held, db.config, db.customers, db.returns, db.cashMovements, db.closedShifts, db.events], async () => {
      await db.outbox.update(row.seq!, { status: "done", result: (data ?? null) as Record<string, unknown> | null, lastError: null });
      if (row.kind === "sale") {
        // `dismissed`: a manager closed this refused sale by hand on the server.
        const r = data as { receipt_number: string | null; dismissed?: boolean };
        await db.sales.update(row.ref, { syncStatus: "done", serverReceiptNumber: r.receipt_number });
      } else if (row.kind === "return") {
        const r = data as { receipt_number: string | null };
        await db.returns.update(row.ref, { syncStatus: "done", serverReceiptNumber: r.receipt_number });
      } else if (row.kind === "exchange") {
        const r = data as { sale?: { receipt_number: string | null }; return?: { receipt_number: string | null } };
        await db.returns.update(row.ref, { syncStatus: "done", serverReceiptNumber: r.return?.receipt_number ?? null });
        const saleUuid = (row.payload.sale as { client_uuid: string }).client_uuid;
        await db.sales.update(saleUuid, { syncStatus: "done", serverReceiptNumber: r.sale?.receipt_number ?? null });
      } else if (row.kind === "cash_movement") {
        await db.cashMovements.update(row.ref, { syncStatus: "done", serverId: (data as { id: string }).id });
      } else if (row.kind === "close_shift") {
        const r = data as { shift_id: string; expected_cash: number; variance: number; variance_status: string; z_number?: string };
        await db.closedShifts.update(r.shift_id, {
          ...(r.z_number ? { zNumber: r.z_number } : {}),
          server: { expected: r.expected_cash, variance: r.variance, status: r.variance_status },
          pendingApproval: r.variance_status === "pending",
        });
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
        await this.rescueRefusedShifts(shiftId);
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
    // A refused held change: the server's copy replaces ours (fetched before the transaction).
    const server = row.kind === "held_save" || row.kind === "held_update" ? await this.transport.heldOrder(row.ref) : null;
    await db.transaction("rw", [db.outbox, db.sales, db.customers, db.held, db.config, db.returns, db.cashMovements, db.events], async () => {
      await db.outbox.update(row.seq!, {
        status: "done",
        result: { rejected: hint },
        lastError: { hint, detail, at: new Date(this.clock.now()).toISOString() },
      });
      if (row.kind === "customer") {
        await db.customers.delete(row.ref);
        await this.rewritePending("customer_id", row.ref, null);
      } else if (row.kind === "open_shift") {
        // The till asks for a shift again; sales already queued on this one wait for it (see applyDone).
        const config = await db.config.get("register");
        if (config?.shift?.id === row.ref) await db.config.put({ ...config, shift: null });
      } else if (server?.ok) {
        if (!server.data) await db.held.delete(row.ref);
        else {
          const h = server.data;
          const local = await db.held.get(row.ref);
          await db.held.put({
            cartUuid: h.cart_uuid,
            cart: { ...(h.cart as HeldRow["cart"]), owner: { id: h.owner_user_id, memberId: h.owner_member_id, name: local?.cart.owner.name ?? null } },
            ownerMemberId: h.owner_member_id,
            status: h.status,
            version: h.version,
            parkedAt: h.parked_at,
          });
        }
      }
    });
  }

  /** Sales queued on a shift the server refused to open move onto the real open shift and are sent again. */
  private async rescueRefusedShifts(shiftId: string) {
    const refused = (await this.db.outbox.where("kind").equals("open_shift").toArray()).filter((r) => r.result?.rejected);
    for (const r of refused) await this.rewritePending("shift_id", r.ref, shiftId, true);
  }

  /** The local copy of a reported row follows its outbox status. */
  private async setStatus(row: OutboxRow, status: "pending" | "failed") {
    if (row.kind === "sale") await this.db.sales.update(row.ref, { syncStatus: status });
    else if (row.kind === "return" || row.kind === "exchange") await this.db.returns.update(row.ref, { syncStatus: status });
    else if (row.kind === "cash_movement") await this.db.cashMovements.update(row.ref, { syncStatus: status });
    if (row.kind === "exchange") {
      await this.db.sales.update((row.payload.sale as { client_uuid: string }).client_uuid, { syncStatus: status });
    }
  }

  /**
   * Points queued, never-sent rows at the server's id (shift_id is in no request hash or signature).
   * Sales, returns, closes, cash movements and events carry a shift; an exchange carries two parts.
   */
  private async rewritePending(field: "shift_id" | "customer_id", from: string, to: string | null, includeFailed = false) {
    const rows = await this.db.outbox.where("status").anyOf(includeFailed ? ["pending", "failed"] : ["pending"]).toArray();
    const fix = (p: Record<string, unknown>) => (p[field] === from ? { ...p, [field]: to } : p);
    for (const r of rows) {
      let payload: Record<string, unknown> | null = null;
      if (r.kind === "exchange") {
        const sale = fix(r.payload.sale as Record<string, unknown>);
        const ret = field === "shift_id" ? fix(r.payload.return as Record<string, unknown>) : (r.payload.return as Record<string, unknown>);
        if (sale !== r.payload.sale || ret !== r.payload.return) payload = { ...r.payload, sale, return: ret };
      } else if (REPORTED_KINDS.includes(r.kind) && r.payload[field] === from && (field === "shift_id" || r.kind === "sale")) {
        payload = fix(r.payload);
      }
      if (!payload) continue;
      // A failed row moved onto a real shift is sent again right away.
      await this.db.outbox.update(r.seq!, { payload, status: "pending", nextAttemptAt: 0 });
      if (r.status === "failed") await this.setStatus(r, "pending");
    }
    // The till's own copies follow, so its X/Z figures and the blind-count check stay on this shift.
    if (field === "shift_id" && to) {
      await this.db.sales.where("shiftId").equals(from).modify({ shiftId: to });
      await this.db.returns.where("shiftId").equals(from).modify({ shiftId: to });
      await this.db.cashMovements.where("shiftId").equals(from).modify({ shiftId: to });
      await this.db.events.where("shiftId").equals(from).modify({ shiftId: to });
    }
    if (field === "customer_id") {
      await this.db.sales.toCollection().modify((s) => {
        if (s.cart.customer?.id === from) s.cart = { ...s.cart, customer: to ? { ...s.cart.customer, id: to } : null };
      });
    }
  }

  /** Receipt photos of synced cash movements: uploaded, then linked; a failure waits for the next cycle. */
  private async uploadPhotos() {
    const todo = await this.db.attachments.toArray();
    if (!todo.length) return;
    const config = await this.db.config.get("register");
    if (!config) return;
    for (const a of todo) {
      if (this.stopped) return;
      const movement = await this.db.cashMovements.get(a.clientUuid);
      if (!movement?.serverId) continue;
      const res = await this.transport.attachCashPhoto({ orgId: config.org.id, storeId: config.store.id, movementId: movement.serverId, blob: a.blob });
      // Refused for good (already linked, not allowed): nothing more to do with it either way.
      if (res.ok || res.kind === "permanent") await this.db.attachments.delete(a.clientUuid);
      else return;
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
    await this.db.returns.where("syncStatus").equals("done").filter((r) => r.createdAt < month).delete();
    await this.db.cashMovements.filter((m) => m.syncStatus === "done" && m.createdAt < month).delete();
    await this.db.events.filter((e) => e.createdAt < month).delete();
    await this.db.closedShifts.filter((c) => c.closedAt < month).delete();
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
