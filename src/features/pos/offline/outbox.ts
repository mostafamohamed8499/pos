"use client";

import type { PricedOrder } from "@/lib/pricing";
import type { Cart, CartApproval } from "../cart/cart-reducer";
import { changeDue, type TenderLine } from "../payments";
import { breakdownDigest, countedCash, type CashBreakdown } from "@/lib/shift-math";
import type { RefundMethod } from "@/lib/refund";
import type {
  CashMovementRow,
  ClosedShiftRow,
  EventRow,
  HeldRow,
  OutboxRow,
  PosDb,
  RegisterConfig,
  ReturnLineRow,
  ReturnRow,
  SaleRow,
} from "./db";
import { actingFields } from "./identity";
import { proofMessage, returnDigest, saleDigest } from "./keys";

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
    approvals: cart.overrideApproval ? { price_override: kindApprovalPayload(cart.overrideApproval) } : null,
    lines: cart.lines.map((l) => ({
      variant_id: l.variant.variantId,
      quantity: l.quantity,
      unit_price: l.variant.unitPrice,
      tax_rate_bp: l.variant.taxRateBp,
      discount: l.discount,
      scale_barcode: l.scale?.barcode ?? null,
      ...(l.priceOverride != null ? { price_override: l.priceOverride } : {}),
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

/**
 * An approval of a Phase 5 action, as the server reads it: signed on the till
 * ("approve|<kind>|<subject>|<amount>") or an approval_id the server gave after its PIN check.
 */
export type KindApproval =
  | { approverMemberId: string; approverName: string | null; amount: number; keyId: string; proof: string }
  | { approverMemberId: string; approverName: string | null; amount: number; approvalId: string };

export function kindApprovalPayload(a: KindApproval) {
  return "proof" in a
    ? { approver_member_id: a.approverMemberId, key_id: a.keyId, amount: a.amount, proof: a.proof }
    : { approval_id: a.approvalId };
}

/** The top-level approval fields (cash movements, events, closes take one approval). */
function approvalFields(a: KindApproval | null) {
  if (!a) return {};
  return "proof" in a ? { approval: kindApprovalPayload(a) } : { approval_id: a.approvalId };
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
      shiftId: config.shift!.id,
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

/** Opens a shift (a drawer owned by the acting member) on this till; it syncs before any sale made on it. */
export async function queueOpenShift(db: PosDb, registerId: string, openingCash: number, actor: Actor, sessionMemberId: string | null) {
  const shiftId = crypto.randomUUID();
  const signed = await actingFields(actor.memberId, sessionMemberId, proofMessage.openShift(shiftId, registerId, actor.memberId, openingCash));
  await db.transaction("rw", [db.config, db.outbox], async () => {
    const config = await db.config.get("register");
    if (!config) throw new Error("no_config");
    if (config.shift) return;
    await db.config.put({
      ...config,
      shift: {
        id: shiftId,
        openedAt: new Date().toISOString(),
        openedByName: actor.name,
        pending: true,
        cashierMemberId: actor.memberId,
        openingCash,
      },
    });
    await db.outbox.add(
      outboxRow("open_shift", shiftId, { registerId, openingCash, clientUuid: crypto.randomUUID(), shiftId, actor: signed }),
    );
  });
}

function base(config: RegisterConfig, deviceId: string) {
  return { store_id: config.store.id, register_id: config.register.id, device_id: deviceId };
}

/**
 * Closes the drawer with a blind count. The server computes the expected cash when the close
 * syncs (after every row queued before it); the till keeps its own figures for the Z-report.
 */
export async function queueCloseShift(
  db: PosDb,
  input: {
    config: RegisterConfig;
    deviceId: string;
    actor: Actor;
    sessionMemberId: string | null;
    breakdown: CashBreakdown;
    terminalTotals: Record<string, number> | null;
    expected: number;
    approval: KindApproval | null;
    closeUuid: string;
    offline: boolean;
    cashierName: string | null;
  },
): Promise<ClosedShiftRow> {
  const { config, actor } = input;
  if (!config.shift) throw new Error("no_shift");
  const shift = config.shift;
  const counted = countedCash(input.breakdown);
  if (counted === null) throw new Error("invalid_count");
  const signed = await actingFields(
    actor.memberId,
    input.sessionMemberId,
    proofMessage.closeShift(input.closeUuid, config.register.id, actor.memberId, counted, breakdownDigest(input.breakdown)),
  );
  const closedAt = new Date().toISOString();
  const row: ClosedShiftRow = {
    id: shift.id,
    closeUuid: input.closeUuid,
    zNumber: "",
    openedAt: shift.openedAt,
    closedAt,
    cashierMemberId: shift.cashierMemberId,
    cashierName: input.cashierName,
    closedByName: actor.name,
    openingCash: shift.openingCash,
    breakdown: input.breakdown,
    counted,
    expected: input.expected,
    terminalTotals: input.terminalTotals,
    approvedByName: input.approval?.approverName ?? null,
    pendingApproval: false,
    server: null,
  };
  await db.transaction("rw", [db.config, db.outbox, db.closedShifts, db.counter], async () => {
    const current = await db.config.get("register");
    if (current?.shift?.id !== shift.id) throw new Error("no_shift");
    const z = (await db.counter.get("zSeq")) ?? { key: "zSeq" as const, nextSeq: 1 };
    await db.counter.put({ key: "zSeq", nextSeq: z.nextSeq + 1 });
    row.zNumber = zNumber(config.store.code, config.register.code, z.nextSeq);
    await db.closedShifts.put(row);
    await db.outbox.add(
      outboxRow("close_shift", input.closeUuid, {
        ...base(config, input.deviceId),
        shift_id: shift.id,
        close_client_uuid: input.closeUuid,
        z_seq: z.nextSeq,
        counted_breakdown: input.breakdown,
        terminal_totals: input.terminalTotals,
        client_closed_at: closedAt,
        offline: input.offline,
        ...approvalFields(input.approval),
        ...signed,
      }),
    );
    await db.config.put({ ...current, shift: null });
  });
  return row;
}

/** {STORE}-{REGISTER}-Z{seq} (same as private.z_number). */
export function zNumber(storeCode: string, registerCode: string, seq: number): string {
  return `${storeCode}-${registerCode}-Z${seq < 1_000_000 ? String(seq).padStart(6, "0") : String(seq)}`;
}

/** A pay-in, pay-out or expense from the drawer (photo of the receipt uploaded once it synced). */
export async function queueCashMovement(
  db: PosDb,
  input: {
    config: RegisterConfig;
    deviceId: string;
    actor: Actor;
    sessionMemberId: string | null;
    kind: CashMovementRow["kind"];
    amount: number;
    reason: string;
    photo: Blob | null;
    approval: KindApproval | null;
    clientUuid: string;
    offline: boolean;
  },
) {
  const { config, actor } = input;
  if (!config.shift) throw new Error("no_shift");
  const reason = input.reason.trim();
  const signed = await actingFields(
    actor.memberId,
    input.sessionMemberId,
    proofMessage.cash(input.clientUuid, config.register.id, actor.memberId, input.kind, input.amount, reason),
  );
  const createdAt = new Date().toISOString();
  await db.transaction("rw", [db.outbox, db.cashMovements, db.attachments], async () => {
    await db.cashMovements.add({
      clientUuid: input.clientUuid,
      shiftId: config.shift!.id,
      kind: input.kind,
      amount: input.amount,
      reason,
      memberId: actor.memberId,
      createdAt,
      hasPhoto: !!input.photo,
      syncStatus: "pending",
    });
    if (input.photo) await db.attachments.add({ clientUuid: input.clientUuid, blob: input.photo, uploaded: false });
    await db.outbox.add(
      outboxRow("cash_movement", input.clientUuid, {
        ...base(config, input.deviceId),
        client_uuid: input.clientUuid,
        shift_id: config.shift!.id,
        kind: input.kind,
        amount: input.amount,
        reason,
        client_created_at: createdAt,
        offline: input.offline,
        ...approvalFields(input.approval),
        ...signed,
      }),
    );
  });
}

/** A line removed, a cart cancelled, the drawer opened without a sale, a receipt reprinted. */
export async function queueEvent(
  db: PosDb,
  input: {
    config: RegisterConfig;
    deviceId: string;
    actor: Actor;
    sessionMemberId: string | null;
    kind: EventRow["kind"];
    amount: number;
    quantity?: number | null;
    variantId?: string | null;
    orderClientUuid?: string | null;
    detail?: Record<string, unknown>;
    approval: KindApproval | null;
    clientUuid?: string;
  },
) {
  const { config, actor } = input;
  const clientUuid = input.clientUuid ?? crypto.randomUUID();
  const amount = Math.max(0, Math.round(input.amount));
  const signed = await actingFields(
    actor.memberId,
    input.sessionMemberId,
    proofMessage.event(clientUuid, config.register.id, actor.memberId, input.kind, amount),
  );
  const createdAt = new Date().toISOString();
  await db.transaction("rw", [db.outbox, db.events], async () => {
    await db.events.add({ clientUuid, shiftId: config.shift?.id ?? null, kind: input.kind, amount, memberId: actor.memberId, createdAt });
    await db.outbox.add(
      outboxRow("pos_events", clientUuid, {
        ...base(config, input.deviceId),
        client_uuid: clientUuid,
        shift_id: config.shift?.id ?? null,
        events: [
          {
            client_uuid: clientUuid,
            kind: input.kind,
            amount,
            quantity: input.quantity ?? null,
            variant_id: input.variantId ?? null,
            order_client_uuid: input.orderClientUuid ?? null,
            detail: input.detail ?? {},
            client_at: createdAt,
            ...approvalFields(input.approval),
            ...signed,
          },
        ],
      }),
    );
  });
}

/** {STORE}-{REGISTER}-R{seq} (same as private.return_receipt_number). */
export function returnReceiptNumber(storeCode: string, registerCode: string, seq: number): string {
  return `${storeCode}-${registerCode}-R${seq < 1_000_000 ? String(seq).padStart(6, "0") : String(seq)}`;
}

export type ReturnDraft = {
  clientUuid: string;
  orderClientUuid: string | null;
  originalReceiptNumber: string | null;
  lines: ReturnLineRow[];
  total: number;
  refundMode: "original" | "cash";
  refunds: Array<{ method: RefundMethod; amount: number }>;
  approvals: { refund?: KindApproval; return_no_receipt?: KindApproval };
  reason: string | null;
};

function returnPayload(draft: ReturnDraft, config: RegisterConfig, deviceId: string, refunds: ReturnRow["refunds"], offline: boolean) {
  return {
    ...base(config, deviceId),
    client_uuid: draft.clientUuid,
    shift_id: config.shift!.id,
    order_client_uuid: draft.orderClientUuid,
    reason: draft.reason,
    client_created_at: new Date().toISOString(),
    offline,
    lines: draft.lines.map((l) =>
      l.line !== null
        ? { line: l.line, quantity: l.quantity, disposition: l.disposition }
        : { variant_id: l.variantId, quantity: l.quantity, unit_price: l.unitPrice, tax_rate_bp: 0, disposition: l.disposition },
    ),
    refund_mode: draft.refundMode,
    refunds,
    expected_total: draft.total,
    approvals: {
      ...(draft.approvals.refund ? { refund: kindApprovalPayload(draft.approvals.refund) } : {}),
      ...(draft.approvals.return_no_receipt ? { return_no_receipt: kindApprovalPayload(draft.approvals.return_no_receipt) } : {}),
    },
  };
}

async function signedReturn(
  draft: ReturnDraft,
  config: RegisterConfig,
  deviceId: string,
  actor: Actor,
  sessionMemberId: string | null,
  refunds: ReturnRow["refunds"],
  offline: boolean,
) {
  const payload = returnPayload(draft, config, deviceId, refunds, offline);
  const signed = await actingFields(
    actor.memberId,
    sessionMemberId,
    proofMessage.ret(draft.clientUuid, config.register.id, actor.memberId, draft.total, returnDigest(payload)),
  );
  return { ...payload, ...signed };
}

function returnRow(draft: ReturnDraft, config: RegisterConfig, actor: Actor, seq: number, refunds: ReturnRow["refunds"],
                   createdAt: string, exchangeSaleUuid: string | null): ReturnRow {
  return {
    clientUuid: draft.clientUuid,
    receiptNumber: returnReceiptNumber(config.store.code, config.register.code, seq),
    receiptSeq: seq,
    createdAt,
    shiftId: config.shift!.id,
    orderClientUuid: draft.orderClientUuid,
    originalReceiptNumber: draft.originalReceiptNumber,
    memberId: actor.memberId,
    memberName: actor.name,
    approverName: draft.approvals.return_no_receipt?.approverName ?? draft.approvals.refund?.approverName ?? null,
    lines: draft.lines,
    refunds,
    total: draft.total,
    kind: exchangeSaleUuid ? "exchange" : "return",
    exchangeSaleUuid,
    syncStatus: "pending",
  };
}

async function nextReturnSeq(db: PosDb) {
  const counter = (await db.counter.get("returnSeq")) ?? { key: "returnSeq" as const, nextSeq: 1 };
  await db.counter.put({ key: "returnSeq", nextSeq: counter.nextSeq + 1 });
  return counter.nextSeq;
}

/** A return: recorded here with its receipt number in one transaction, then synced after its sale. */
export async function queueReturn(
  db: PosDb,
  input: { draft: ReturnDraft; config: RegisterConfig; deviceId: string; actor: Actor; sessionMemberId: string | null; offline: boolean },
): Promise<ReturnRow> {
  const { draft, config } = input;
  if (!config.shift) throw new Error("no_shift");
  const unsigned = await signedReturn(draft, config, input.deviceId, input.actor, input.sessionMemberId, draft.refunds, input.offline);
  return db.transaction("rw", [db.counter, db.outbox, db.returns], async () => {
    const existing = await db.returns.get(draft.clientUuid);
    if (existing) return existing;
    const seq = await nextReturnSeq(db);
    const row = returnRow(draft, config, input.actor, seq, draft.refunds, unsigned.client_created_at, null);
    await db.returns.add(row);
    await db.outbox.add(outboxRow("return", draft.clientUuid, { ...unsigned, receipt_seq: seq }));
    return row;
  });
}

/**
 * An exchange: the return and the new sale go to the server as one row (complete_exchange, one
 * transaction). The credit is the smaller of the two totals; a bigger return refunds the rest in cash.
 */
export async function queueExchange(
  db: PosDb,
  input: {
    draft: ReturnDraft;
    cart: Cart;
    payments: TenderLine[];
    priced: PricedOrder;
    config: RegisterConfig;
    seller: Actor;
    sessionMemberId: string | null;
    deviceId: string;
    offline: boolean;
  },
): Promise<{ sale: SaleRow; ret: ReturnRow }> {
  const { draft, cart, priced, config, seller } = input;
  if (!config.shift) throw new Error("no_shift");
  const credit = Math.min(draft.total, priced.total);
  const refunds: ReturnRow["refunds"] = [
    ...(credit > 0 ? [{ method: "exchange" as const, amount: credit }] : []),
    ...(draft.total > credit ? [{ method: "cash" as const, amount: draft.total - credit }] : []),
  ];
  const exchangeTender: TenderLine | null =
    credit > 0 ? { clientUuid: crypto.randomUUID(), method: "exchange", amount: credit, tendered: null, reference: null } : null;
  const payments = exchangeTender ? [exchangeTender, ...input.payments] : input.payments;
  const ret = await signedReturn({ ...draft, refundMode: "cash" }, config, input.deviceId, seller, input.sessionMemberId, refunds, input.offline);
  const unsignedSale = salePayload(
    cart,
    { storeId: config.store.id, registerId: config.register.id, shiftId: config.shift.id, deviceId: input.deviceId, receiptSeq: 0, offline: input.offline },
    priced.total,
    payments,
  );
  const signedSale = await actingFields(
    seller.memberId,
    input.sessionMemberId,
    proofMessage.sale(cart.clientUuid, config.register.id, seller.memberId, priced.total, saleDigest(unsignedSale)),
  );
  return db.transaction("rw", [db.counter, db.outbox, db.sales, db.returns, db.carts], async () => {
    const counter = await db.counter.get("seq");
    if (!counter) throw new Error("no_counter");
    const seq = counter.nextSeq;
    await db.counter.put({ key: "seq", nextSeq: seq + 1 });
    const returnSeq = await nextReturnSeq(db);
    const stock = new Map<string, number>();
    for (const l of cart.lines) {
      if (l.variant.trackInventory) stock.set(l.variant.variantId, (stock.get(l.variant.variantId) ?? 0) + l.quantity);
    }
    const sale: SaleRow = {
      shiftId: config.shift!.id,
      clientUuid: cart.clientUuid,
      receiptNumber: receiptNumber(config.store.code, config.register.code, seq),
      receiptSeq: seq,
      createdAt: unsignedSale.client_created_at,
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
    const row = returnRow({ ...draft, refundMode: "cash" }, config, seller, returnSeq, refunds, ret.client_created_at, cart.clientUuid);
    await db.sales.add(sale);
    await db.returns.add(row);
    await db.outbox.add(
      outboxRow("exchange", draft.clientUuid, {
        store_id: config.store.id,
        register_id: config.register.id,
        return: { ...ret, receipt_seq: returnSeq },
        sale: { ...unsignedSale, receipt_seq: seq, ...signedSale },
      }),
    );
    const open = await db.carts.get(seller.memberId);
    if (open?.cart.clientUuid === cart.clientUuid) await db.carts.delete(seller.memberId);
    return { sale, ret: row };
  });
}
