"use client";

import { priceOrder } from "@/lib/pricing";
import { expectedCash, type DrawerFlows } from "@/lib/shift-math";
import { lineGross } from "../cart/cart-reducer";
import type { CashMovementRow, EventRow, PosDb, RegisterConfig, ReturnRow, SaleRow } from "./db";

// The open drawer as this till sees it: its own sales, returns, cash movements and drawer events
// of the shift (one device holds the register, so that is all of them). Same formula as the
// server (src/lib/shift-math.ts); the server's figure is the one stored when the close syncs.

export type LocalShiftTotals = DrawerFlows & {
  expected: number;
  salesCount: number;
  salesTotal: number;
  discountTotal: number;
  returnsCount: number;
  returnsTotal: number;
  /** Sale tenders by method (cash net of change); "exchange" is credit, never the drawer. */
  salesByMethod: Record<string, number>;
  refundsByMethod: Record<string, number>;
  events: Record<EventRow["kind"], number>;
  /** Rows of this shift not synced yet (the Z-report says so). */
  unsynced: number;
};

function ofShift<T extends { shiftId?: string; createdAt: string }>(rows: T[], shiftId: string, openedAt: string) {
  // Sales from before Phase 5 carry no shift: matched by time on this register.
  return rows.filter((r) => (r.shiftId ? r.shiftId === shiftId : r.createdAt >= openedAt));
}

export function shiftTotalsFrom(
  shift: NonNullable<RegisterConfig["shift"]>,
  sales: SaleRow[],
  returns: ReturnRow[],
  movements: CashMovementRow[],
  events: EventRow[],
): LocalShiftTotals {
  const s = ofShift(sales, shift.id, shift.openedAt);
  const r = returns.filter((x) => x.shiftId === shift.id);
  const m = movements.filter((x) => x.shiftId === shift.id);
  const e = events.filter((x) => x.shiftId === shift.id);
  const add = (acc: Record<string, number>, k: string, v: number) => ((acc[k] = (acc[k] ?? 0) + v), acc);
  const salesByMethod = s.flatMap((x) => x.payments).reduce((acc, p) => add(acc, p.method, p.amount), {} as Record<string, number>);
  const refundsByMethod = r.flatMap((x) => x.refunds).reduce((acc, p) => add(acc, p.method, p.amount), {} as Record<string, number>);
  const flows: DrawerFlows = {
    openingCash: shift.openingCash,
    cashSales: salesByMethod.cash ?? 0,
    cashRefunds: refundsByMethod.cash ?? 0,
    payIns: m.filter((x) => x.kind === "pay_in").reduce((a, x) => a + x.amount, 0),
    payOuts: m.filter((x) => x.kind === "pay_out").reduce((a, x) => a + x.amount, 0),
    expenses: m.filter((x) => x.kind === "expense").reduce((a, x) => a + x.amount, 0),
  };
  const kinds: EventRow["kind"][] = ["void_line", "void_cart", "no_sale", "reprint", "price_override"];
  return {
    ...flows,
    expected: expectedCash(flows),
    salesCount: s.length,
    salesTotal: s.reduce((a, x) => a + x.total, 0),
    discountTotal: s.reduce((a, x) => a + x.discountTotal, 0),
    returnsCount: r.length,
    returnsTotal: r.reduce((a, x) => a + x.total, 0),
    salesByMethod,
    refundsByMethod,
    events: Object.fromEntries(kinds.map((k) => [k, e.filter((x) => x.kind === k).length])) as LocalShiftTotals["events"],
    unsynced:
      s.filter((x) => x.syncStatus !== "done").length +
      r.filter((x) => x.syncStatus !== "done").length +
      m.filter((x) => x.syncStatus !== "done").length,
  };
}

export async function localShiftTotals(db: PosDb, shift: NonNullable<RegisterConfig["shift"]>): Promise<LocalShiftTotals> {
  const [byShift, untagged, returns, movements, events] = await Promise.all([
    db.sales.where("shiftId").equals(shift.id).toArray(),
    // Sales from before Phase 5 carry no shift id: matched by time.
    db.sales.where("createdAt").aboveOrEqual(shift.openedAt.slice(0, 10)).filter((s) => !s.shiftId).toArray(),
    db.returns.where("shiftId").equals(shift.id).toArray(),
    db.cashMovements.where("shiftId").equals(shift.id).toArray(),
    db.events.where("shiftId").equals(shift.id).toArray(),
  ]);
  return shiftTotalsFrom(shift, [...byShift, ...untagged], returns, movements, events);
}

/** Per-line totals of a sale as it was rung up (same pricing as complete_order). */
export function saleLineTotals(sale: SaleRow) {
  return priceOrder(
    sale.cart.lines.map((l) => ({ gross: lineGross(l), taxRateBp: l.variant.taxRateBp, discount: l.discount })),
    sale.cart.orderDiscount,
    sale.pricesIncludeTax,
  ).lines;
}
