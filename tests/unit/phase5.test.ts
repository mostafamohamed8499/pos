import { describe, expect, it } from "vitest";
import { CODE128_PATTERNS, code128Encodable, code128Values, code128Widths } from "@/lib/code128";
import { canApprove, maxDiscountBp, permissionFor, type RolePermissions } from "@/lib/permissions";
import { allocateRefund, refundLine, returnable } from "@/lib/refund";
import { breakdownDigest, cashVariance, compactBreakdown, countedCash, expectedCash, varianceNeedsApproval } from "@/lib/shift-math";
import { returnDigest, saleDigest } from "@/features/pos/offline/keys";
import { shiftTotalsFrom } from "@/features/pos/offline/shift-totals";

// Same vectors as supabase/tests/12_shifts_cash.test.sql and 13_returns.test.sql. Keep them in sync.
describe("drawer math (piasters)", () => {
  it("counts the drawer by denomination", () => {
    expect(countedCash({ "20000": 3, "1000": 1 })).toBe(61000);
    expect(countedCash({ "20000": 1, "1000": 4, "100": 4, "25": 1 })).toBe(24425);
    expect(countedCash({ "50": 3, "25": 2 })).toBe(200);
    expect(countedCash({})).toBe(0);
    expect(countedCash({ "300": 1 })).toBeNull();
    expect(countedCash({ "100": -1 })).toBeNull();
    expect(countedCash({ "100": 1.5 })).toBeNull();
  });
  it("signs the count largest note first, like the server", () => {
    expect(breakdownDigest({ "100": 4, "20000": 1, "25": 1 })).toBe("20000:1;100:4;25:1");
    expect(compactBreakdown({ "25": 1, "100": 0, "20000": 2 })).toEqual({ "20000": 2, "25": 1 });
  });
  it("expected = opening + cash sales − cash refunds + pay-ins − pay-outs − expenses", () => {
    const flows = { openingCash: 20000, cashSales: 1000, cashRefunds: 1000, payIns: 5000, payOuts: 300, expenses: 250 };
    expect(expectedCash(flows)).toBe(24450);
    expect(cashVariance(24425, 24450)).toBe(-25);
    expect(expectedCash({ openingCash: 0, cashSales: 0, cashRefunds: 0, payIns: 0, payOuts: 25500, expenses: 0 })).toBe(-25500);
  });
  it("asks for an approval only above the threshold", () => {
    expect(varianceNeedsApproval(-25, 2000)).toBe(false);
    expect(varianceNeedsApproval(2000, 2000)).toBe(false);
    expect(varianceNeedsApproval(3000, 2000)).toBe(true);
    expect(varianceNeedsApproval(-4000, 2000)).toBe(true);
  });
  it("totals a shift from the till's own rows: change, card and exchange credit stay out of the drawer", () => {
    const shift = { id: "s", openedAt: "2026-10-31T08:00:00Z", openedByName: null, pending: false, cashierMemberId: "m", openingCash: 20000 };
    const sale = (total: number, payments: Array<{ method: string; amount: number }>) =>
      ({ shiftId: "s", createdAt: "2026-10-31T09:00:00Z", total, discountTotal: 0, syncStatus: "done", payments }) as never;
    const totals = shiftTotalsFrom(
      shift,
      [sale(1000, [{ method: "cash", amount: 1000 }]), sale(2000, [{ method: "card", amount: 2000 }]),
       sale(1200, [{ method: "exchange", amount: 1000 }, { method: "cash", amount: 200 }])],
      [{ shiftId: "s", total: 1000, refunds: [{ method: "cash", amount: 1000 }], syncStatus: "pending" } as never],
      [
        { shiftId: "s", kind: "pay_in", amount: 5000, syncStatus: "done" } as never,
        { shiftId: "s", kind: "pay_out", amount: 300, syncStatus: "done" } as never,
        { shiftId: "s", kind: "expense", amount: 250, syncStatus: "done" } as never,
        { shiftId: "other", kind: "pay_in", amount: 99999, syncStatus: "done" } as never,
      ],
      [],
    );
    expect(totals).toMatchObject({ cashSales: 1200, cashRefunds: 1000, expected: 24650, salesCount: 3, unsynced: 1 });
    expect(totals.salesByMethod).toEqual({ cash: 1200, card: 2000, exchange: 1000 });
  });
});

describe("refunds", () => {
  it("refunds a line in proportion, the last of it takes the remainder", () => {
    expect(refundLine(36000, 750, 0, 0, 250)).toBe(12000);
    expect(refundLine(1000, 3, 0, 0, 1)).toBe(333);
    expect(refundLine(1000, 3, 1, 333, 1)).toBe(333);
    expect(refundLine(1000, 3, 2, 666, 1)).toBe(334);
    expect(refundLine(1001, 2, 0, 0, 1)).toBe(501);
    expect(refundLine(5, 8, 0, 0, 1)).toBe(1);
    expect(refundLine(5, 8, 5, 5, 1)).toBe(0);
    expect(refundLine(5, 8, 5, 5, 3)).toBe(0);
    expect(refundLine(0, 4, 0, 0, 2)).toBe(0);
    expect(returnable(750, 250)).toBe(500);
    expect(returnable(3, 5)).toBe(0);
  });
  it("splits a refund across the original tenders, never more than is left in one", () => {
    expect(allocateRefund({ card: 20000, cash: 16000 }, 12000)).toEqual([
      { method: "cash", amount: 5333 },
      { method: "card", amount: 6667 },
    ]);
    expect(allocateRefund({ card: 8000, cash: 16000 }, 24000)).toEqual([
      { method: "cash", amount: 16000 },
      { method: "card", amount: 8000 },
    ]);
    expect(allocateRefund({ card: 100 }, 200)).toBeNull();
    expect(allocateRefund({ cash: 500 }, 0)).toEqual([]);
    const split = allocateRefund({ cash: 1, card: 1, wallet: 1 }, 2)!;
    expect(split.reduce((a, s) => a + s.amount, 0)).toBe(2);
  });
});

describe("permissions", () => {
  const row = (role: "manager" | "cashier", patch: Partial<RolePermissions>): RolePermissions => ({
    role, max_discount_bp: 1000, refund: "approve", refund_limit: 0, return_no_receipt: "approve", void_line: "allow",
    void_cart: "approve", price_override: "deny", no_sale: "approve", reprint: "allow", view_shift_totals: "deny",
    cash_movement: "allow", cash_movement_limit: 20000, ...patch,
  });
  const matrix = [
    row("cashier", {}),
    row("manager", { max_discount_bp: 10000, refund: "allow", refund_limit: null, price_override: "approve", cash_movement_limit: null }),
  ];
  it("follows the matrix, with limits turning allow into approve", () => {
    expect(permissionFor(matrix, "cashier", "cash_movement", 20000)).toBe("allow");
    expect(permissionFor(matrix, "cashier", "cash_movement", 20001)).toBe("approve");
    expect(permissionFor(matrix, "cashier", "price_override")).toBe("deny");
    expect(permissionFor(matrix, "owner", "price_override")).toBe("allow");
    expect(permissionFor([], "cashier", "reprint")).toBe("deny");
  });
  it("lets an approver approve only what their own role may do outright", () => {
    expect(canApprove(matrix, "manager", "refund", 50000)).toBe(true);
    expect(canApprove(matrix, "manager", "price_override")).toBe(false);
    expect(canApprove(matrix, "owner", "price_override")).toBe(true);
    expect(canApprove(matrix, "cashier", "reprint")).toBe(false);
  });
  it("reads the discount limit per role", () => {
    expect(maxDiscountBp(matrix, "cashier")).toBe(1000);
    expect(maxDiscountBp(matrix, "owner")).toBe(10000);
  });
});

describe("signatures shared with the server", () => {
  it("signs a sale without an override exactly as in Phase 4", () => {
    expect(saleDigest({ lines: [{ variant_id: "v", quantity: 1, unit_price: 1000 }], payments: [] })).toBe("v:1:1000::::|:||");
    expect(saleDigest({ lines: [{ variant_id: "v", quantity: 1, unit_price: 1000, price_override: 700 }] })).toBe("v:1:1000:::::700|:||");
  });
  it("signs a return like private.return_digest", () => {
    expect(
      returnDigest({
        order_client_uuid: "o",
        lines: [{ line: 1, quantity: 250, disposition: "damaged" }, { variant_id: "v", quantity: 2, unit_price: 1000 }],
        refund_mode: "cash",
        refunds: [{ method: "cash", amount: 2000 }],
        client_created_at: "t",
      }),
    ).toBe("o|1:250:damaged:;v:2:restock:1000|cash|cash:2000|t");
  });
});

describe("Code 128 receipt barcode", () => {
  it("has 107 symbols of 11 modules (stop: 13)", () => {
    expect(CODE128_PATTERNS).toHaveLength(106);
    for (const p of CODE128_PATTERNS) expect([...p].reduce((a, c) => a + Number(c), 0)).toBe(11);
  });
  it("encodes start B + data + check + stop", () => {
    const w = code128Widths("MAIN-R1-000123");
    // Start B, "MAIN-R1-" (8), switch to set C, 00 01 23 (3), check; then the stop symbol.
    expect(w.reduce((a, b) => a + b, 0)).toBe(11 * (1 + 8 + 1 + 3 + 1) + 13);
    expect(code128Values("MAIN-R1-000123").slice(-4)).toEqual([99, 0, 1, 23]);
    // An odd run keeps its first digit in set B; a short run or one in the middle stays in B.
    expect(code128Values("R-12345")).toEqual([50, 13, 17, 99, 23, 45]);
    expect(code128Values("A123B")).toEqual([33, 17, 18, 19, 34]);
    // A long run in the middle switches to C and back (100 = Code B).
    expect(code128Values("A123456/2")).toEqual([33, 99, 12, 34, 56, 100, 15, 18]);
    expect(w.slice(0, 6).join("")).toBe("211214");
    expect(code128Encodable("مرتجع")).toBe(false);
  });
});
