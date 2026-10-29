"use client";

import type { PricedOrder } from "@/lib/pricing";
import type { Cart, CartApproval } from "../cart/cart-reducer";
import { changeDue, type TenderLine } from "../payments";
import type { HeldRow, OutboxRow, PosDb, RegisterConfig, SaleRow } from "./db";
import { actingFields } from "./identity";
import { proofMessage, saleDigest } from "./keys";

// Everything the till changes is written here first, in one Dexie transaction with its local
// effect, then sent by the sync engine in order. A sale is final once queueSale resolves: the
// receipt prints from the local row, whatever the network does next.

/** {STORE}-{REGISTER}-{seq}, padded to 6 digits and never cut (same as private.receipt_number). */
export function receiptNumber(storeCode: string, registerCode: string, seq: number): string {
  return `${storeCode}-${registerCode}-${seq < 1_000_000 ? String(seq).padStart(6, "0") : String(seq)}`;
}

function outboxRow(kind: OutboxRow["kind"], ref: string, payload: Record<string, unknown>): OutboxRow {
  return { kind, ref, payload, status: "pending", attempts: 0, nextAttemptAt: 0, lastError: null, createdAt: new Date().toISOString() };
}

export type Actor = { memberId: string; userId: string; name: string | null };

/** complete_order's payload for a sale made on this device. */
export function salePayload(
  cart: Cart,
  ctx: { storeId: string; registerId: string; shiftId: string; deviceId: string; receiptSeq: number; offline: boolean },
  expectedTotal: number,
  payments: TenderLine[],
) {
  return {
    client_uuid: cart.clientUuid,
    device_id: ctx.deviceId,
    store_id: ctx.storeId,
    register_id: ctx.registerId,
    shift_id: ctx.shiftId,
    customer_id: cart.customer?.id ?? null,
    note: cart.note.trim() || null,
    client_created_at: new Date().toISOString(),
    receipt_seq: ctx.receiptSeq,
    offline: ctx.offline,
    order_discount: cart.orderDiscount,
    approval: approvalPayload(cart.approval),
    approval_id: cart.approval && "approvalId" in cart.approval ? cart.approval.approvalId : null,
    lines: cart.lines.map((l) => ({
      variant_id: l.variant.variantId,
      quantity: l.quantity,
      unit_price: l.variant.unitPrice,
      tax_rate_bp: l.variant.taxRateBp,
      discount: l.discount,
      scale_barcode: l.scale?.barcode ?? null,
    })),
    payments: payments.map((p) => ({
      client_uuid: p.clientUuid,
      method: p.method,
      amount: p.amount,
      tendered: p.tendered,
      reference: p.reference,
    })),
    expected_total: expectedTotal,
  };
}

function approvalPayload(a: CartApproval | null) {
  return a && "proof" in a ? { approver_member_id: a.approverMemberId, key_id: a.keyId, amount: a.amount, proof: a.proof } : null;
}

/** Records a paid sale: receipt number, outbox row, local stock. Throws if storage refuses it. */
export async function queueSale(
  db: PosDb,
  input: {
    cart: Cart;
    payments: TenderLine[];
    priced: PricedOrder;
    config: RegisterConfig;
    seller: Actor;
    sessionMemberId: string | null;
    deviceId: string;
    offline: boolean;
  },
): Promise<SaleRow> {
  const { cart, payments, priced, config, seller } = input;
  if (!config.shift) throw new Error("no_shift");
  // Signed before the transaction (WebCrypto can't run inside one); the receipt seq isn't signed.
  const unsigned = salePayload(
    cart,
    {
      storeId: config.store.id,
      registerId: config.register.id,
      shiftId: config.shift.id,
      deviceId: input.deviceId,
      receiptSeq: 0,
      offline: input.offline,
    },
    priced.total,
    payments,
  );
  const signed = await actingFields(
    seller.memberId,
    input.sessionMemberId,
    proofMessage.sale(cart.clientUuid, config.register.id, seller.memberId, priced.total, saleDigest(unsigned)),
  );

  return db.transaction("rw", [db.counter, db.outbox, db.sales, db.held, db.carts], async () => {
    const existing = await db.sales.get(cart.clientUuid);
    if (existing) return { ...existing, alreadySold: true }; // a double tap: the sale is already recorded
    const counter = await db.counter.get("seq");
    if (!counter) throw new Error("no_counter");
    const seq = counter.nextSeq;
    await db.counter.put({ key: "seq", nextSeq: seq + 1 });

    const payload = { ...unsigned, receipt_seq: seq, ...signed };
    const stock = new Map<string, number>();
    for (const l of cart.lines) {
      if (l.variant.trackInventory) stock.set(l.variant.variantId, (stock.get(l.variant.variantId) ?? 0) + l.quantity);
    }
    const sale: SaleRow = {
      clientUuid: cart.clientUuid,
      receiptNumber: receiptNumber(config.store.code, config.register.code, seq),
      receiptSeq: seq,
      createdAt: payload.client_created_at,
      sellerMemberId: seller.memberId,
      sellerName: seller.name,
      cart,
      payments,
      subtotal: priced.subtotal,
      discountTotal: priced.discountTotal,
      taxTotal: priced.taxTotal,
      total: priced.total,
      changeDue: changeDue(payments),
      pricesIncludeTax: config.org.pricesIncludeTax,
      stock: [...stock].map(([variantId, quantity]) => ({ variantId, quantity })),
      syncStatus: "pending",
    };
    await db.sales.add(sale);
    await db.outbox.add(outboxRow("sale", cart.clientUuid, payload));
    // A cart that was held is sold now (complete_order marks the server row too).
    const held = await db.held.get(cart.clientUuid);
    if (held) await db.held.put({ ...held, status: "sold" });
    // The sold cart leaves the till with the sale, whatever happens to the screen next.
    const open = await db.carts.get(seller.memberId);
    if (open?.cart.clientUuid === cart.clientUuid) await db.carts.delete(seller.memberId);
    return sale;
  });
}

function heldBase(config: RegisterConfig, cartUuid: string) {
  return { cart_uuid: cartUuid, store_id: config.store.id, register_id: config.register.id, at: new Date().toISOString() };
}

/** Parks a cart under the acting member (new hold, or the owner holding it again). */
export async function queueHold(db: PosDb, cart: Cart, config: RegisterConfig, actor: Actor, sessionMemberId: string | null) {
  const current = await db.held.get(cart.clientUuid);
  const base = current?.version ?? 0;
  const signed = await actingFields(actor.memberId, sessionMemberId, proofMessage.hold(cart.clientUuid, actor.memberId, base));
  const owned: Cart = { ...cart, owner: { id: actor.userId, memberId: actor.memberId, name: actor.name }, approval: null };
  await db.transaction("rw", [db.held, db.outbox], async () => {
    const row: HeldRow = {
      cartUuid: cart.clientUuid,
      cart: owned,
      ownerMemberId: actor.memberId,
      status: "held",
      version: base + 1,
      parkedAt: new Date().toISOString(),
    };
    await db.held.put(row);
    await db.outbox.add(outboxRow("held_save", cart.clientUuid, { ...heldBase(config, cart.clientUuid), cart: owned, base_version: base, ...signed }));
  });
}

/** Resumes or discards a held cart. Someone other than its owner brings a signed approval. */
export async function queueHeldUpdate(
  db: PosDb,
  held: HeldRow,
  action: "resume" | "discard",
  config: RegisterConfig,
  actor: Actor,
  sessionMemberId: string | null,
  approval: { approverMemberId: string; keyId: string; proof: string } | null,
) {
  const signed = await actingFields(actor.memberId, sessionMemberId, proofMessage.update(action, held.cartUuid, actor.memberId));
  await db.transaction("rw", [db.held, db.outbox], async () => {
    await db.held.put({
      ...held,
      status: action === "resume" ? "resumed" : "discarded",
      ownerMemberId: actor.memberId,
      version: held.version + 1,
    });
    await db.outbox.add(
      outboxRow("held_update", held.cartUuid, {
        ...heldBase(config, held.cartUuid),
        action,
        ...signed,
        approval: approval
          ? { approver_member_id: approval.approverMemberId, key_id: approval.keyId, proof: approval.proof }
          : null,
      }),
    );
  });
}

/** A customer added at the till; sales may use the id at once. */
export async function queueCustomer(db: PosDb, c: { id: string; orgId: string; name: string; phone: string | null }) {
  await db.transaction("rw", [db.customers, db.outbox], async () => {
    await db.customers.put({ id: c.id, name: c.name, phone: c.phone, isActive: true, pending: true });
    await db.outbox.add(outboxRow("customer", c.id, c));
  });
}

/** Opens a shift on this till; it syncs before any sale made on it. */
export async function queueOpenShift(db: PosDb, registerId: string, openingCash: number, openedByName: string | null) {
  const shiftId = crypto.randomUUID();
  await db.transaction("rw", [db.config, db.outbox], async () => {
    const config = await db.config.get("register");
    if (!config) throw new Error("no_config");
    if (config.shift) return;
    await db.config.put({ ...config, shift: { id: shiftId, openedAt: new Date().toISOString(), openedByName, pending: true } });
    await db.outbox.add(
      outboxRow("open_shift", shiftId, { registerId, openingCash, clientUuid: crypto.randomUUID(), shiftId }),
    );
  });
}
