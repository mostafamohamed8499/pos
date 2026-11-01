import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gtinCheckDigit } from "@/lib/barcode";
import { emptyCart, priceCart, type Cart } from "@/features/pos/cart/cart-reducer";
import { findCode, searchVariants } from "@/features/pos/offline/catalog";
import { PosDb, setMeta, type RegisterConfig } from "@/features/pos/offline/db";
import { forgetKeys, verifyPin } from "@/features/pos/offline/identity";
import { createMemberKey, importSigningKey, lockAfterFailure, proofMessage, saleDigest, sign } from "@/features/pos/offline/keys";
import {
  queueCloseShift,
  queueCustomer,
  queueExchange,
  queueHold,
  queueOpenShift,
  queueReturn,
  queueSale,
  receiptNumber,
  type ReturnDraft,
} from "@/features/pos/offline/outbox";
import { applyPage } from "@/features/pos/offline/pull";
import { returnableFromSale } from "@/features/pos/offline/returns";
import { localShiftTotals } from "@/features/pos/offline/shift-totals";
import { backoffMs, FAILED_RETRY_MS, SyncEngine } from "@/features/pos/offline/sync-engine";
import { classify, type Outcome, type PullAnswer, type Transport } from "@/features/pos/offline/transport";
import type { PosVariant } from "@/features/pos/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const REGISTER = "r0000000-0000-4000-8000-000000000001";
const ME = { memberId: "m-cashier", userId: "u-cashier", name: "Mona" };

function pullAnswer(patch: Partial<PullAnswer> = {}): PullAnswer {
  return {
    upper: "100",
    after: {},
    has_more: false,
    categories: [],
    products: [
      { id: "p1", category_id: null, name_ar: "بيبسي", name_en: "Pepsi", tax_rate_bp: 0, image_path: null, search_text: "بيبسي pepsi", is_active: true },
      { id: "p2", category_id: null, name_ar: "لوز", name_en: "Almonds", tax_rate_bp: 0, image_path: null, search_text: "لوز almonds", is_active: true },
    ],
    variants: [
      { id: "v1", product_id: "p1", name_ar: null, name_en: null, sell_by: "unit", price: 1000, price_per_kg: null, sku: "PEPSI", barcode: "12345670", scale_plu: null, track_inventory: true, low_stock_threshold: null, sort_order: 0, is_active: true },
      { id: "v2", product_id: "p2", name_ar: null, name_en: null, sell_by: "weight", price: null, price_per_kg: 48000, sku: "ALM", barcode: null, scale_plu: "0123", track_inventory: true, low_stock_threshold: null, sort_order: 0, is_active: true },
    ],
    customers: [],
    stock: [{ variant_id: "v1", on_hand: 10 }],
    held: [],
    org: { id: "org", name: "Org", prices_include_tax: true, sync_alert_hours: 4, max_offline_approval_bp: 2000, max_offline_approval_amount: 50000, shift_variance_threshold: 2000, return_window_days: 14 },
    permissions: [],
    returned: [],
    last_return_seq: 0,
    last_z_seq: 0,
    store: { id: "store", name: "Maadi", code: "MAADI", phone: null, address: null, receipt_header: null, receipt_footer: null, scale_barcode: { prefixes: ["20", "21", "22", "23", "24", "25", "26", "27", "28"], plu_length: 5, value: "weight" }, is_active: true },
    register: { id: REGISTER, name: "R1", code: "R1", is_active: true },
    last_seq: 122,
    shift: { id: "shift-1", opened_at: "2026-10-30T08:00:00Z", opened_by_name: "Mona", cashier_member_id: ME.memberId, opening_cash: 0 },
    device: null,
    members: [{ member_id: ME.memberId, user_id: ME.userId, name: "Mona", role: "cashier", key_id: null, wrapped: null }],
    till_keys: [],
    ...patch,
  };
}

const ok = <T,>(data: T): Outcome<T> => ({ ok: true, data });
const offline = { ok: false, kind: "network", hint: null, detail: null } as const;

function fakeTransport() {
  const sent: Array<Record<string, unknown>> = [];
  const answers: Array<Outcome<unknown>> = [];
  const t = {
    sent,
    /** The next complete_order answers (then: success). Every send is recorded in `sent`. */
    answer: (...outcomes: Array<Outcome<unknown>>) => void answers.push(...outcomes),
    completeOrder: vi.fn(async (p: Record<string, unknown>) => {
      sent.push(p);
      return (answers.shift() ??
        ok({ order_id: "o", receipt_number: "MAADI-R1-" + String(p.receipt_seq).padStart(6, "0"), replayed: false })) as Outcome<never>;
    }),
    openShift: vi.fn(async (p: { shiftId: string }) => ok(p.shiftId)),
    addCustomer: vi.fn(async (c: { id: string }) => ok({ id: c.id })),
    saveHeld: vi.fn(async () => ok({ ok: true, version: 1 })),
    updateHeld: vi.fn(async () => ok({ ok: true, version: 2 })),
    reportFailure: vi.fn(async () => ok(null)),
    pull: vi.fn(async () => ok(pullAnswer())),
    heartbeat: vi.fn(async () => ok({ ok: true })),
    claim: vi.fn(async () => ok({ ok: true, last_seq: 122 })),
    heldOrder: vi.fn(async (): Promise<Outcome<PullAnswer["held"][number] | null>> => ok(null)),
    refreshSession: vi.fn(async () => false),
    /** Every RPC in the order it was called (sale, return, close…). */
    calls: [] as string[],
    returnAnswers: [] as Array<Outcome<unknown>>,
    completeReturn: vi.fn(async (p: Record<string, unknown>) => {
      t.calls.push("return");
      sent.push(p);
      return (t.returnAnswers.shift() ?? ok({ return_id: "r", receipt_number: "MAADI-R1-R" + String(p.receipt_seq).padStart(6, "0"), replayed: false })) as Outcome<never>;
    }),
    completeExchange: vi.fn(async (p: Record<string, unknown>) => {
      t.calls.push("exchange");
      sent.push(p);
      return ok({ sale: { receipt_number: "S" }, return: { receipt_number: "R" } });
    }),
    closeShift: vi.fn(async (p: Record<string, unknown>) => {
      t.calls.push("close");
      return ok({ shift_id: p.shift_id, replayed: false, counted_cash: 0, expected_cash: 0, variance: 0, variance_status: "ok" });
    }),
    recordCashMovement: vi.fn(async () => ok({ id: "cm", replayed: false })),
    recordPosEvents: vi.fn(async () => ok({ recorded: 1 })),
    attachCashPhoto: vi.fn(async () => ok(null)),
  };
  const completeOrder = t.completeOrder;
  t.completeOrder = vi.fn(async (p: Record<string, unknown>) => {
    t.calls.push("sale");
    return completeOrder(p);
  });
  return t as typeof t & Transport;
}

let db: PosDb;
let config: RegisterConfig;

beforeEach(async () => {
  db = new PosDb("test-" + crypto.randomUUID());
  await applyPage(db, pullAnswer());
  config = (await db.config.get("register"))!;
});

afterEach(async () => {
  forgetKeys();
  db.close();
  await db.delete();
});

async function variant(id: string): Promise<PosVariant> {
  const v = (await searchVariants(db, { limit: 50 })).items.find((x) => x.variantId === id);
  if (!v) throw new Error("no variant " + id);
  return v;
}

async function cartWith(lines: Array<{ id: string; qty: number }>, owner = ME): Promise<Cart> {
  const cart = emptyCart(crypto.randomUUID(), new Date().toISOString(), { id: owner.userId, memberId: owner.memberId, name: owner.name });
  for (const [i, l] of lines.entries()) {
    cart.lines.push({ key: `k${i}`, variant: await variant(l.id), quantity: l.qty, discount: null, scale: null });
  }
  return cart;
}

async function sell(cart: Cart) {
  const priced = priceCart(cart, config.org.pricesIncludeTax);
  return queueSale(db, {
    cart,
    payments: priced.total ? [{ clientUuid: crypto.randomUUID(), method: "cash", amount: priced.total, tendered: priced.total, reference: null }] : [],
    priced,
    config,
    seller: ME,
    sessionMemberId: ME.memberId,
    deviceId: "device-1",
    offline: true,
  });
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------
describe("member keys", () => {
  it("unwraps with the right PIN only", async () => {
    const { wrapped } = await createMemberKey("4826", 1000);
    expect(await (await import("@/features/pos/offline/keys")).unlockMemberKey(wrapped, "4826")).not.toBeNull();
    expect(await (await import("@/features/pos/offline/keys")).unlockMemberKey(wrapped, "4827")).toBeNull();
  });

  it("binds a till key to its browser: the right PIN fails without that device's pepper", async () => {
    const pepper = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const other = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const { wrapped } = await createMemberKey("258046", 1000, pepper);
    const { unlockMemberKey } = await import("@/features/pos/offline/keys");
    expect(wrapped.bound).toBe(true);
    expect(await unlockMemberKey(wrapped, "258046", pepper)).not.toBeNull();
    expect(await unlockMemberKey(wrapped, "258046", other)).toBeNull();
    expect(await unlockMemberKey(wrapped, "258046", null)).toBeNull();
  });

  it("signs exactly like pgcrypto (vector shared with 11_offline.test.sql)", async () => {
    const secret = new Uint8Array(createHash("sha256").update("test-member-key").digest());
    const key = await importSigningKey(secret);
    expect(await sign(key, "sale|c1|r1|m1|1200")).toBe("53f99f23fd096d99e830bb893af288dc208cb6f81d7918d8e24a8ff470225e62");
  });

  it("digests a sale exactly like private.sale_digest (vector from SQL)", () => {
    const digest = saleDigest({
      lines: [
        { variant_id: "v1", quantity: 250, unit_price: 48000, tax_rate_bp: 0, discount: { kind: "percent", value: 1000 }, scale_barcode: null },
        { variant_id: "v2", quantity: 2, unit_price: 700, tax_rate_bp: 1400, discount: null, scale_barcode: "2100123002502" },
      ],
      order_discount: { kind: "amount", value: 500 },
      payments: [
        { method: "cash", amount: 12000, tendered: 20000 },
        { method: "card", amount: 1400, tendered: null },
      ],
      client_created_at: "2026-10-30T09:15:00.123Z",
    });
    expect(digest).toBe(
      "v1:250:48000:0:percent:1000:;v2:2:700:1400:::2100123002502|amount:500|cash:12000:20000;card:1400:|2026-10-30T09:15:00.123Z",
    );
    expect(proofMessage.sale("c1", "r1", "m1", 1200, digest)).toBe(`sale|c1|r1|m1|1200|${digest}`);
  });

  it("locks like the server: 15 min at 5, doubling, capped at 24 h", () => {
    expect(lockAfterFailure(4, 0)).toBeNull();
    expect(lockAfterFailure(5, 0)).toBe(15 * 60_000);
    expect(lockAfterFailure(10, 0)).toBe(30 * 60_000);
    expect(lockAfterFailure(50, 0)).toBe(24 * 60 * 60_000);
  });

  it("throttles wrong PINs on the till and blocks the key after 20", async () => {
    const { wrapped } = await createMemberKey("4826", 1000);
    const member = { memberId: "m-x", userId: "u-x", name: "X", role: "manager" as const, keyId: "key-1", wrapped };
    let now = 0;
    for (let i = 1; i <= 4; i++) expect((await verifyPin(db, member, "0000", { now })).ok).toBe(false);
    expect(await verifyPin(db, member, "0000", { now })).toMatchObject({ ok: false, reason: "locked" });
    expect(await verifyPin(db, member, "4826", { now })).toMatchObject({ ok: false, reason: "locked" });
    now += 16 * 60_000;
    expect((await verifyPin(db, member, "4826", { now })).ok).toBe(true);
    for (let i = 1; i <= 20; i++) {
      now += 25 * 60 * 60_000;
      await verifyPin(db, member, "1111", { now });
    }
    expect(await verifyPin(db, member, "4826", { now: now + 1e9 })).toMatchObject({ ok: false, reason: "blocked" });
    expect((await verifyPin(db, { ...member, keyId: "key-2" }, "4826", { now: now + 1e9 })).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Local catalog
// ---------------------------------------------------------------------------
describe("local catalog", () => {
  it("searches names (Arabic-normalised), prefers an exact code, and finds scale labels", async () => {
    expect((await searchVariants(db, { query: "PEP", limit: 10 })).items.map((v) => v.variantId)).toEqual(["v1"]);
    expect((await searchVariants(db, { query: "ALM", limit: 10 })).items.map((v) => v.variantId)).toEqual(["v2"]);
    expect((await findCode(db, "12345670", config.store.scaleFormat as never))?.variant.variantId).toBe("v1");
    // 21 + PLU 00123 + 00250 g + check digit
    const body = "210012300250";
    const label = await findCode(db, body + gtinCheckDigit(body), config.store.scaleFormat as never);
    expect(label).toMatchObject({ variant: { variantId: "v2" }, scaleGrams: 250 });
  });

  it("subtracts this till's unsynced sales from the pulled stock", async () => {
    await sell(await cartWith([{ id: "v1", qty: 3 }]));
    expect((await variant("v1")).onHand).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------
describe("queueSale", () => {
  it("numbers receipts on the device after the server's last seq, once per sale", async () => {
    await db.counter.put({ key: "seq", nextSeq: 123 });
    const cart = await cartWith([{ id: "v1", qty: 1 }]);
    const a = await sell(cart);
    const again = await sell(cart); // double tap
    const b = await sell(await cartWith([{ id: "v1", qty: 2 }]));
    expect([a.receiptNumber, again.receiptNumber, b.receiptNumber]).toEqual(["MAADI-R1-000123", "MAADI-R1-000123", "MAADI-R1-000124"]);
    expect(await db.outbox.where("kind").equals("sale").count()).toBe(2);
    expect(receiptNumber("A", "R", 1_234_567)).toBe("A-R-1234567");
  });

  it("puts the device, seq, tax rate and price at time of sale in the payload", async () => {
    await sell(await cartWith([{ id: "v1", qty: 2 }]));
    const row = (await db.outbox.toArray())[0];
    expect(row.payload).toMatchObject({
      device_id: "device-1",
      receipt_seq: 123,
      offline: true,
      acting_member_id: ME.memberId,
      lines: [{ variant_id: "v1", quantity: 2, unit_price: 1000, tax_rate_bp: 0 }],
      expected_total: 2000,
    });
  });
});

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------
describe("sync engine", () => {
  const ctx = { registerId: REGISTER, deviceId: "device-1", appVersion: "test" };
  let now = 1_000_000;
  const clock = { now: () => now };

  it("sends in order, and stops at the first sale with no answer (order is kept)", async () => {
    const t = fakeTransport();
    const first = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    await sell(await cartWith([{ id: "v1", qty: 2 }]));
    t.answer(offline);
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run();
    expect(t.completeOrder).toHaveBeenCalledTimes(1);
    expect(engine.state.online).toBe(false);
    expect(t.pull).not.toHaveBeenCalled();

    now += backoffMs(1, () => 1) + 1;
    await engine.run();
    expect(t.sent.map((p) => p.client_uuid)).toEqual([first.clientUuid, first.clientUuid, expect.any(String)]);
    expect(await db.sales.where("syncStatus").equals("done").count()).toBe(2);
    expect(t.pull).toHaveBeenCalled();
  });

  it("resends a sale a closed tab left mid-send (same client_uuid: the server replays)", async () => {
    const t = fakeTransport();
    const sale = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    await db.outbox.toCollection().modify({ status: "syncing" });
    t.answer(ok({ order_id: "o", receipt_number: sale.receiptNumber, replayed: true }));
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.sent[0].client_uuid).toBe(sale.clientUuid);
    expect((await db.outbox.toArray())[0].status).toBe("done");
  });

  it("parks a refused sale as failed, reports it, carries on, and retries it every 10 minutes", async () => {
    const t = fakeTransport();
    const bad = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    const good = await sell(await cartWith([{ id: "v1", qty: 2 }]));
    t.answer({ ok: false, kind: "permanent", hint: "price_unknown", detail: null });
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run();
    expect(await db.sales.get(bad.clientUuid)).toMatchObject({ syncStatus: "failed" });
    expect(await db.sales.get(good.clientUuid)).toMatchObject({ syncStatus: "done" });
    expect(t.reportFailure).toHaveBeenCalledWith(expect.objectContaining({ client_uuid: bad.clientUuid }), "price_unknown", null, "sale");

    // A manager fixed it on the server: the till's retry is answered as a replay.
    t.answer(ok({ order_id: "o", receipt_number: bad.receiptNumber, replayed: true }));
    await engine.run();
    expect(await db.sales.get(bad.clientUuid)).toMatchObject({ syncStatus: "failed" }); // not due yet
    now += FAILED_RETRY_MS;
    await engine.run();
    expect(await db.sales.get(bad.clientUuid)).toMatchObject({ syncStatus: "done" });
  });

  it("pauses on an expired session after one refresh attempt", async () => {
    const t = fakeTransport();
    await sell(await cartWith([{ id: "v1", qty: 1 }]));
    t.answer(...Array(5).fill({ ok: false, kind: "auth", hint: null, detail: null }));
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run();
    expect(t.refreshSession).toHaveBeenCalledTimes(1);
    expect(engine.state.authExpired).toBe(true);
    expect((await db.outbox.toArray())[0].status).toBe("pending");
  });

  it("moves queued sales onto the shift the server already had open", async () => {
    const t = fakeTransport();
    await db.config.put({ ...config, shift: null });
    await queueOpenShift(db, REGISTER, 0, { memberId: ME.memberId, userId: ME.userId, name: "Mona" }, ME.memberId);
    config = (await db.config.get("register"))!;
    const localShift = config.shift!.id;
    await sell(await cartWith([{ id: "v1", qty: 1 }]));
    t.openShift.mockResolvedValueOnce(ok("server-shift"));
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.sent[0].shift_id).toBe("server-shift");
    expect(localShift).not.toBe("server-shift");
  });

  it("moves queued sales onto a customer already on file with that phone", async () => {
    const t = fakeTransport();
    await queueCustomer(db, { id: "c-local", orgId: "org", name: "Ali", phone: "01001234567" });
    const cart = await cartWith([{ id: "v1", qty: 1 }]);
    cart.customer = { id: "c-local", name: "Ali", phone: "01001234567" };
    await sell(cart);
    t.addCustomer.mockResolvedValueOnce(ok({ id: "c-server" }));
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.sent[0].customer_id).toBe("c-server");
  });

  it("lets the server's copy win when a held-order change is refused (no full re-pull)", async () => {
    const t = fakeTransport();
    const cart = await cartWith([{ id: "v1", qty: 1 }]);
    await queueHold(db, cart, config, ME, ME.memberId);
    await setMeta(db, "pullCursor", "100");
    t.saveHeld.mockResolvedValueOnce(ok({ ok: false, reason: "conflict", version: 4 }));
    t.heldOrder.mockResolvedValueOnce(
      ok({ cart_uuid: cart.clientUuid, owner_member_id: "m-other", owner_user_id: "u-other", cart: { ...cart, lines: [] }, status: "resumed", version: 4, parked_at: "x" }),
    );
    await new SyncEngine(db, t, ctx, clock).run();
    expect((await db.outbox.toArray())[0]).toMatchObject({ status: "done", result: { rejected: "conflict" } });
    expect(await db.held.get(cart.clientUuid)).toMatchObject({ status: "resumed", version: 4, ownerMemberId: "m-other" });
    expect(t.pull).toHaveBeenLastCalledWith(REGISTER, "100", null, null);
  });

  it("drains a sale a manager closed by hand, and reported failures no longer hold sign-out", async () => {
    const t = fakeTransport();
    const sale = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    t.answer({ ok: false, kind: "permanent", hint: "price_unknown", detail: null });
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run();
    expect((await db.outbox.toArray())[0]).toMatchObject({ status: "failed", reported: true });
    t.answer(ok({ order_id: null, receipt_number: null, replayed: false, dismissed: true }));
    now += FAILED_RETRY_MS;
    await engine.run();
    expect(await db.sales.get(sale.clientUuid)).toMatchObject({ syncStatus: "done" });
  });

  it("treats a repeatable error without a key as a refusal, so the queue keeps moving", async () => {
    expect(classify({ code: "22P02", message: "bad uuid" }, 400)).toMatchObject({ kind: "permanent", hint: "22P02" });
    expect(classify({ code: "57014", message: "timeout" }, 500)).toMatchObject({ kind: "transient" });
    expect(classify({ code: "", message: "Failed to fetch" }, 0)).toMatchObject({ kind: "network" });
    expect(classify({ code: "PGRST301" }, 401)).toMatchObject({ kind: "auth" });
  });

  it("asks for a new shift when the server refuses one, and rescues the sales queued on it", async () => {
    const t = fakeTransport();
    await db.config.put({ ...config, shift: null });
    await queueOpenShift(db, REGISTER, 0, { memberId: ME.memberId, userId: ME.userId, name: "Mona" }, ME.memberId);
    config = (await db.config.get("register"))!;
    const deadShift = config.shift!.id;
    const sale = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    t.pull.mockResolvedValue(ok(pullAnswer({ shift: null })));
    t.openShift.mockResolvedValueOnce({ ok: false, kind: "permanent", hint: "register_unavailable", detail: null });
    t.answer({ ok: false, kind: "permanent", hint: "shift_not_open", detail: null });
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run();
    expect((await db.config.get("register"))!.shift).toBeNull();
    expect(await db.sales.get(sale.clientUuid)).toMatchObject({ syncStatus: "failed" });

    await queueOpenShift(db, REGISTER, 0, { memberId: ME.memberId, userId: ME.userId, name: "Mona" }, ME.memberId);
    t.openShift.mockResolvedValueOnce(ok("server-shift"));
    await engine.run();
    expect(t.sent.at(-1)).toMatchObject({ client_uuid: sale.clientUuid, shift_id: "server-shift" });
    expect(await db.sales.get(sale.clientUuid)).toMatchObject({ syncStatus: "done" });
    expect(deadShift).not.toBe("server-shift");
  });

  it("also moves those sales onto a shift the server already had open", async () => {
    const t = fakeTransport();
    await db.config.put({ ...config, shift: null });
    await queueOpenShift(db, REGISTER, 0, { memberId: ME.memberId, userId: ME.userId, name: "Mona" }, ME.memberId);
    config = (await db.config.get("register"))!;
    const sale = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    t.openShift.mockResolvedValueOnce({ ok: false, kind: "permanent", hint: "register_unavailable", detail: null });
    t.answer({ ok: false, kind: "permanent", hint: "shift_not_open", detail: null });
    const engine = new SyncEngine(db, t, ctx, clock);
    await engine.run(); // the pull brings shift-1, open on the server
    await engine.run();
    expect(t.sent.at(-1)).toMatchObject({ client_uuid: sale.clientUuid, shift_id: "shift-1" });
    expect(await db.sales.get(sale.clientUuid)).toMatchObject({ syncStatus: "done" });
  });

  it("stops between rows once stopped (another tab took the register)", async () => {
    const t = fakeTransport();
    await sell(await cartWith([{ id: "v1", qty: 1 }]));
    await sell(await cartWith([{ id: "v1", qty: 2 }]));
    const engine = new SyncEngine(db, t, ctx, clock);
    t.completeOrder.mockImplementationOnce(async (p: Record<string, unknown>) => {
      t.sent.push(p);
      engine.stop();
      return ok({ order_id: "o", receipt_number: "x", replayed: false }) as Outcome<never>;
    });
    await engine.run();
    expect(t.sent).toHaveLength(1);
  });

  it("keeps a held cart with queued changes over the pulled copy", async () => {
    const cart = await cartWith([{ id: "v1", qty: 1 }]);
    await queueHold(db, cart, config, ME, ME.memberId);
    await applyPage(
      db,
      pullAnswer({
        held: [{ cart_uuid: cart.clientUuid, owner_member_id: ME.memberId, owner_user_id: ME.userId, cart: { ...cart, lines: [] }, status: "discarded", version: 9, parked_at: "x" }],
      }),
    );
    expect(await db.held.get(cart.clientUuid)).toMatchObject({ status: "held", version: 1 });
  });

  it("never lowers the receipt counter, and jumps past numbers the server already has", async () => {
    await db.counter.put({ key: "seq", nextSeq: 200 });
    await applyPage(db, pullAnswer({ last_seq: 150 }));
    expect((await db.counter.get("seq"))!.nextSeq).toBe(200);
    await applyPage(db, pullAnswer({ last_seq: 300 }));
    expect((await db.counter.get("seq"))!.nextSeq).toBe(301);
  });
});

// ---------------------------------------------------------------------------
// Phase 5: returns, exchanges and closes go through the same ordered outbox
// ---------------------------------------------------------------------------
function returnOf(saleUuid: string, line: number, qty: number, amount: number): ReturnDraft {
  return {
    clientUuid: crypto.randomUUID(),
    orderClientUuid: saleUuid,
    originalReceiptNumber: null,
    lines: [{ line, variantId: "v1", name: "Pepsi", sellBy: "unit", quantity: qty, unitPrice: null, amount, tax: 0, disposition: "restock" }],
    total: amount,
    refundMode: "cash",
    refunds: [{ method: "cash", amount }],
    approvals: {},
    reason: null,
  };
}

describe("returns and closes in the outbox", () => {
  const ctx = { registerId: REGISTER, deviceId: "device-1", appVersion: "test" };
  const clock = { now: () => Date.now() };
  it("sends an offline sale before its return, which names the line by its number", async () => {
    const t = fakeTransport();
    const sale = await sell(await cartWith([{ id: "v1", qty: 2 }]));
    const ret = await queueReturn(db, { draft: returnOf(sale.clientUuid, 1, 1, 1000), config, deviceId: "device-1", actor: ME, sessionMemberId: ME.memberId, offline: true });
    expect(ret.receiptNumber).toBe("MAADI-R1-R000001");
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.calls).toEqual(["sale", "return"]);
    expect(t.sent.at(-1)).toMatchObject({ order_client_uuid: sale.clientUuid, lines: [{ line: 1, quantity: 1 }], receipt_seq: 1 });
    expect(await db.returns.get(ret.clientUuid)).toMatchObject({ syncStatus: "done", serverReceiptNumber: "MAADI-R1-R000001" });
  });

  it("keeps and reports a return the server refuses, after its refused sale, never ahead of it", async () => {
    const t = fakeTransport();
    const sale = await sell(await cartWith([{ id: "v1", qty: 1 }]));
    const ret = await queueReturn(db, { draft: returnOf(sale.clientUuid, 1, 1, 1000), config, deviceId: "device-1", actor: ME, sessionMemberId: ME.memberId, offline: true });
    t.answer({ ok: false, kind: "permanent", hint: "price_unknown", detail: null });
    t.returnAnswers.push({ ok: false, kind: "permanent", hint: "order_not_found", detail: null });
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.calls.slice(0, 2)).toEqual(["sale", "return"]);
    expect(await db.returns.get(ret.clientUuid)).toMatchObject({ syncStatus: "failed" });
    expect(t.reportFailure).toHaveBeenCalledWith(expect.objectContaining({ client_uuid: ret.clientUuid }), "order_not_found", null, "return");
    expect(await db.outbox.where("ref").equals(ret.clientUuid).first()).toMatchObject({ status: "failed", reported: true });
  });

  it("closes the drawer: a blind count is queued (no expected amount sent) and the till needs a new shift", async () => {
    const t = fakeTransport();
    const closed = await queueCloseShift(db, {
      config, deviceId: "device-1", actor: ME, sessionMemberId: ME.memberId, breakdown: { "20000": 1, "25": 2 },
      terminalTotals: null, expected: 20050, approval: null, closeUuid: crypto.randomUUID(), offline: true, cashierName: "Mona",
    });
    expect(closed.counted).toBe(20050);
    expect(closed.zNumber).toBe("MAADI-R1-Z000001");
    expect((await db.config.get("register"))!.shift).toBeNull();
    const row = (await db.outbox.where("kind").equals("close_shift").first())!;
    expect(row.payload).toMatchObject({ shift_id: "shift-1", z_seq: 1, counted_breakdown: { "20000": 1, "25": 2 } });
    expect(row.payload).not.toHaveProperty("expected_cash");
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.calls).toContain("close");
  });

  it("a pull doesn't bring back a drawer whose close hasn't landed yet", async () => {
    await queueCloseShift(db, {
      config, deviceId: "device-1", actor: ME, sessionMemberId: ME.memberId, breakdown: {}, terminalTotals: null,
      expected: 0, approval: null, closeUuid: crypto.randomUUID(), offline: true, cashierName: "Mona",
    });
    await applyPage(db, pullAnswer()); // the server still has shift-1 open
    expect((await db.config.get("register"))!.shift).toBeNull();
  });

  it("moves the till's own rows onto the server's shift, so its drawer figures stay right", async () => {
    const t = fakeTransport();
    await db.config.put({ ...config, shift: null });
    await queueOpenShift(db, REGISTER, 50000, ME, ME.memberId);
    config = (await db.config.get("register"))!;
    const sale = await sell(await cartWith([{ id: "v1", qty: 2 }]));
    t.openShift.mockResolvedValueOnce(ok("server-shift"));
    t.pull.mockResolvedValue(ok(pullAnswer({ shift: { id: "server-shift", opened_at: "2026-11-01T00:30:00Z", opened_by_name: "Mona", cashier_member_id: ME.memberId, opening_cash: 50000 } })));
    await new SyncEngine(db, t, ctx, clock).run();
    expect((await db.sales.get(sale.clientUuid))!.shiftId).toBe("server-shift");
    const shift = (await db.config.get("register"))!.shift!;
    expect(shift.id).toBe("server-shift");
    // Found by shift id even though the server's open time is a later day than the sale.
    expect((await localShiftTotals(db, shift)).cashSales).toBe(2000);
  });

  it("offers the original tenders only for what this till knows: no exchange credit, no unknown refunds", async () => {
    const sale = await sell(await cartWith([{ id: "v1", qty: 2 }]));
    await db.sales.update(sale.clientUuid, {
      payments: [
        { clientUuid: "p1", method: "exchange", amount: 1000, tendered: null, reference: null },
        { clientUuid: "p2", method: "card", amount: 1000, tendered: null, reference: null },
      ],
    });
    expect((await returnableFromSale(db, (await db.sales.get(sale.clientUuid))!, "en")).refundable).toEqual({ card: 1000 });
    await db.returned.put({ id: "x", returnClientUuid: "elsewhere", orderClientUuid: sale.clientUuid, line: 1, quantity: 1, amount: 1000, taxAmount: 0 });
    const r = await returnableFromSale(db, (await db.sales.get(sale.clientUuid))!, "en");
    expect(r.refundable).toEqual({});
    expect(r.lines[0]).toMatchObject({ returnedQty: 1, returnedAmount: 1000 });
  });

  it("queues an exchange as one row: credit on both sides, the rest refunded in cash", async () => {
    const t = fakeTransport();
    const old = await sell(await cartWith([{ id: "v1", qty: 3 }]));
    const cart = await cartWith([{ id: "v1", qty: 1 }]);
    const priced = priceCart(cart, true);
    const { sale, ret } = await queueExchange(db, {
      draft: returnOf(old.clientUuid, 1, 2, 2000), cart, payments: [], priced, config, seller: ME,
      sessionMemberId: ME.memberId, deviceId: "device-1", offline: true,
    });
    expect(sale.payments).toEqual([expect.objectContaining({ method: "exchange", amount: 1000 })]);
    expect(ret.refunds).toEqual([{ method: "exchange", amount: 1000 }, { method: "cash", amount: 1000 }]);
    expect(await db.outbox.where("kind").equals("exchange").count()).toBe(1);
    await new SyncEngine(db, t, ctx, clock).run();
    expect(t.calls).toEqual(["sale", "exchange"]);
    expect(await db.returns.get(ret.clientUuid)).toMatchObject({ syncStatus: "done", kind: "exchange" });
  });
});
