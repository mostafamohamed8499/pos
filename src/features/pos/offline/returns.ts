"use client";

import { refundLine, returnable, type RefundMethod } from "@/lib/refund";
import type { SellBy } from "@/lib/quantity";
import { variantLabel } from "../format";
import type { PosDb, SaleRow } from "./db";
import type { FoundOrder } from "./transport";
import { saleLineTotals } from "./shift-totals";

// What can still come back from a sale, from this till's copy (synced or not) or the server's
// (online lookup of another register's receipt). The server re-checks every line under a lock.

export type ReturnableLine = {
  /** Its line number in the sale (1-based). */
  line: number;
  variantId: string;
  name: string;
  sellBy: SellBy;
  sold: number;
  returnedQty: number;
  returnedAmount: number;
  lineTotal: number;
  tax: number;
  returnedTax: number;
};

export type ReturnableSale = {
  orderClientUuid: string;
  receiptNumber: string;
  soldAt: string;
  sellerName: string | null;
  lines: ReturnableLine[];
  /** Still refundable per tender (exchange credit counts as cash). */
  refundable: Partial<Record<RefundMethod, number>>;
  /** Found online: another register's sale (this till has no copy). */
  remote: boolean;
};


/** A sale of this till, with what was returned so far (pulled from the server, plus returns queued here). */
export async function returnableFromSale(db: PosDb, sale: SaleRow, locale: "ar" | "en"): Promise<ReturnableSale> {
  const pulled = await db.returned.where("orderClientUuid").equals(sale.clientUuid).toArray();
  const pulledReturns = new Set(pulled.map((r) => r.returnClientUuid));
  const notPulled = (await db.returns.where("orderClientUuid").equals(sale.clientUuid).toArray()).filter(
    (r) => !pulledReturns.has(r.clientUuid),
  );
  const priced = saleLineTotals(sale);
  const lines = sale.cart.lines.map((l, i): ReturnableLine => {
    const line = i + 1;
    const fromServer = pulled.filter((r) => r.line === line);
    const fromHere = notPulled.flatMap((r) => r.lines).filter((x) => x.line === line);
    return {
      line,
      variantId: l.variant.variantId,
      name: variantLabel(l.variant, locale),
      sellBy: l.variant.sellBy,
      sold: l.quantity,
      returnedQty: fromServer.reduce((a, r) => a + r.quantity, 0) + fromHere.reduce((a, r) => a + r.quantity, 0),
      returnedAmount: fromServer.reduce((a, r) => a + r.amount, 0) + fromHere.reduce((a, r) => a + r.amount, 0),
      lineTotal: priced[i].lineTotal,
      tax: priced[i].tax,
      returnedTax: fromServer.reduce((a, r) => a + (r.taxAmount ?? 0), 0) + fromHere.reduce((a, r) => a + r.tax, 0),
    };
  });
  // Exchange credit is never refunded as "original" cash (the server keeps it apart), and the
  // till doesn't know which tenders another register refunded: then only cash is offered.
  const localReturns = await db.returns.where("orderClientUuid").equals(sale.clientUuid).toArray();
  const local = new Set(localReturns.map((r) => r.clientUuid));
  const foreign = pulled.some((r) => !local.has(r.returnClientUuid));
  const refundable: Partial<Record<RefundMethod, number>> = {};
  if (!foreign) {
    for (const p of sale.payments) {
      if (p.method !== "exchange") refundable[p.method] = (refundable[p.method] ?? 0) + p.amount;
    }
    for (const r of localReturns) {
      for (const f of r.refunds) if (f.method !== "exchange") refundable[f.method] = Math.max(0, (refundable[f.method] ?? 0) - f.amount);
    }
  }
  return {
    orderClientUuid: sale.clientUuid,
    receiptNumber: sale.serverReceiptNumber ?? sale.receiptNumber,
    soldAt: sale.createdAt,
    sellerName: sale.sellerName,
    lines,
    refundable,
    remote: false,
  };
}

export function returnableFromServer(found: FoundOrder, locale: "ar" | "en"): ReturnableSale {
  return {
    orderClientUuid: found.order.client_uuid,
    receiptNumber: found.order.receipt_number,
    soldAt: found.order.completed_at,
    sellerName: found.order.seller_name,
    lines: found.items.map((i) => ({
      line: i.line,
      variantId: i.variant_id,
      name: locale === "en" && i.name_en ? i.name_en : i.name_ar,
      sellBy: i.sell_by,
      sold: i.quantity,
      returnedQty: i.returned_quantity,
      returnedAmount: i.returned_amount,
      lineTotal: i.line_total,
      tax: i.tax_amount,
      returnedTax: i.returned_tax,
    })),
    refundable: Object.fromEntries(Object.entries(found.refundable).filter(([k]) => k !== "exchange")) as Partial<Record<RefundMethod, number>>,
    remote: true,
  };
}

/** The refund (and its tax) for returning `qty` of a line now; null when more than is left. */
export function lineRefund(l: ReturnableLine, qty: number): { amount: number; tax: number } | null {
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > returnable(l.sold, l.returnedQty)) return null;
  return {
    amount: refundLine(l.lineTotal, l.sold, l.returnedQty, l.returnedAmount, qty),
    tax: refundLine(l.tax, l.sold, l.returnedQty, l.returnedTax, qty),
  };
}

/** Finds a sale on this till by its printed receipt number (or the server's, after a collision suffix). */
export async function findLocalSale(db: PosDb, receipt: string): Promise<SaleRow | undefined> {
  const code = receipt.trim().toUpperCase();
  return db.sales.filter((s) => s.receiptNumber === code || s.serverReceiptNumber === code).first();
}
