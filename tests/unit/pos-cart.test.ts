import { describe, expect, it } from "vitest";
import { cartReducer, emptyCart, priceCart, type Cart } from "@/features/pos/cart/cart-reducer";
import type { SaleRow } from "@/features/pos/offline/db";
import { errorKey } from "@/features/pos/format";
import { addTender, changeDue, MAX_CASH_OVER, remainingDue } from "@/features/pos/payments";
import { receiptFromSale } from "@/features/pos/receipt/receipt-data";
import { createScanDetector } from "@/features/pos/scanner";
import type { PosVariant } from "@/features/pos/types";

const AP = { approverMemberId: "member-m", keyId: "key-1", amount: 500, proof: "ab" };

const variant = (over: Partial<PosVariant>): PosVariant => ({
  variantId: "v1", productId: "p1", nameAr: "بيبسي", nameEn: "Pepsi", variantNameAr: null, variantNameEn: null,
  sellBy: "unit", unitPrice: 1000, taxRateBp: 0, sku: null, barcode: null, imagePath: null, categoryId: null,
  trackInventory: true, onHand: 10, threshold: null, ...over,
});
const pepsi = variant({});
const almond = variant({ variantId: "v2", nameAr: "لوز", sellBy: "weight", unitPrice: 48000 });

describe("cartReducer", () => {
  const start = emptyCart("uuid-1", "2026-10-29T10:00:00Z", { id: "user-a", memberId: "member-a", name: "Mona" });

  it("merges taps on the same unit item", () => {
    let c = cartReducer(start, { type: "add", variant: pepsi, quantity: 1, key: "a" });
    c = cartReducer(c, { type: "add", variant: pepsi, quantity: 1, key: "b" });
    expect(c.lines).toHaveLength(1);
    expect(c.lines[0].quantity).toBe(2);
  });

  it("keeps weight items and scale labels on their own lines", () => {
    let c = cartReducer(start, { type: "add", variant: almond, quantity: 250, key: "a" });
    c = cartReducer(c, { type: "add", variant: almond, quantity: 100, key: "b" });
    expect(c.lines).toHaveLength(2);
    expect(priceCart(c, true).total).toBe(12000 + 4800);
  });

  it("locks the quantity of scale label lines and charges a label price", () => {
    let c = cartReducer(start, {
      type: "add", variant: almond, quantity: 1249, key: "s", scale: { barcode: "2000123050003", price: 5000 },
    });
    c = cartReducer(c, { type: "setQuantity", key: "s", quantity: 10 });
    expect(c.lines[0].quantity).toBe(1249);
    expect(priceCart(c, true).total).toBe(5000);
  });

  it("refuses invalid quantities", () => {
    let c = cartReducer(start, { type: "add", variant: pepsi, quantity: 0, key: "a" });
    expect(c.lines).toHaveLength(0);
    c = cartReducer(start, { type: "add", variant: pepsi, quantity: 2, key: "a" });
    c = cartReducer(c, { type: "setQuantity", key: "a", quantity: 1.5 });
    expect(c.lines[0].quantity).toBe(2);
  });

  it("clears the approval whenever discounts or lines change", () => {
    let c: Cart = cartReducer(start, { type: "add", variant: pepsi, quantity: 10, key: "a" });
    c = cartReducer(c, { type: "setApproval", approval: AP });
    c = cartReducer(c, { type: "setOrderDiscount", discount: { kind: "percent", value: 2000 } });
    expect(c.approval).toBeNull();
    expect(priceCart(c, true)).toMatchObject({ subtotal: 10000, discountTotal: 2000, total: 8000 });
    c = cartReducer(c, { type: "setApproval", approval: AP });
    c = cartReducer(c, { type: "setCustomer", customer: { id: "c", name: "x", phone: null } });
    expect(c.approval).toBe(AP);
  });

  it("clear starts a new sale with a new key", () => {
    const c = cartReducer(cartReducer(start, { type: "add", variant: pepsi, quantity: 1, key: "a" }), {
      type: "clear", clientUuid: "uuid-2", startedAt: "x",
    });
    expect(c).toMatchObject({ clientUuid: "uuid-2", lines: [] });
  });
});

describe("payments", () => {
  it("cash covers what is due and the rest is change", () => {
    const p = addTender(14300, [], "cash", 20000, "p1")!;
    expect(p[0]).toMatchObject({ amount: 14300, tendered: 20000 });
    expect(remainingDue(14300, p)).toBe(0);
    expect(changeDue(p)).toBe(5700);
  });
  it("splits cash and card; card can't exceed what is due", () => {
    const p1 = addTender(14300, [], "cash", 10000, "p1")!;
    expect(addTender(14300, p1, "card", 5000, "p2")).toBeNull();
    const p2 = addTender(14300, p1, "card", 4300, "p2", " 4421 ")!;
    expect(p2[1]).toMatchObject({ amount: 4300, tendered: null, reference: "4421" });
    expect(remainingDue(14300, p2)).toBe(0);
    expect(addTender(14300, p2, "cash", 100, "p3")).toBeNull();
  });
});

describe("scan detector", () => {
  const feed = (keys: string[], gap: number, d = createScanDetector()) => {
    let t = 1000;
    let out: string | null = null;
    for (const k of keys) {
      out = d.push(k, (t += gap));
    }
    return out;
  };
  it("detects a fast burst ended by Enter", () => {
    expect(feed([..."6221234567890", "Enter"], 10)).toBe("6221234567890");
  });
  it("ignores human typing", () => {
    expect(feed([..."6221234567890", "Enter"], 120)).toBeNull();
  });
  it("ignores short bursts", () => {
    expect(feed([..."123", "Enter"], 5)).toBeNull();
  });
  it("starts a new burst after a pause", () => {
    const d = createScanDetector();
    d.push("x", 0);
    d.push("y", 500);
    expect(feed([..."12345670", "Enter"], 8, d)).toBe("12345670");
  });
});

describe("review regressions", () => {
  const start = emptyCart("uuid-1", "2026-10-29T10:00:00Z", { id: "user-a", memberId: "member-a", name: "Mona" });

  it("re-derives the grams of a price label when the price per kg changes", () => {
    const cumin = variant({ variantId: "v4", sellBy: "weight", unitPrice: 4004 });
    let c = cartReducer(start, { type: "add", variant: cumin, quantity: 1249, key: "s", scale: { barcode: "2000123050003", price: 5000 } });
    c = cartReducer(c, { type: "updatePrices", variants: [{ ...cumin, unitPrice: 5000 }] });
    expect(c.lines[0].quantity).toBe(1000);
    expect(priceCart(c, true).total).toBe(5000);
  });

  it("rekey keeps the cart under a new key and drops the approval", () => {
    let c = cartReducer(start, { type: "add", variant: pepsi, quantity: 2, key: "a" });
    c = cartReducer(c, { type: "setApproval", approval: AP });
    c = cartReducer(c, { type: "rekey", clientUuid: "uuid-9" });
    expect(c).toMatchObject({ clientUuid: "uuid-9", approval: null });
    expect(c.lines).toHaveLength(1);
  });

  it("refuses cash far above what's due", () => {
    expect(addTender(1000, [], "cash", 1000 + MAX_CASH_OVER, "p")).not.toBeNull();
    expect(addTender(1000, [], "cash", 1001 + MAX_CASH_OVER, "p")).toBeNull();
  });

  it("only blind-retries when the server never answered", () => {
    expect(errorKey(null)).toBe("network");
    expect(errorKey(null, "22P02")).toBe("unexpected");
    expect(errorKey("price_changed", "P0001")).toBe("price_changed");
    expect(errorKey("something_new", "P0001")).toBe("unexpected");
  });
});

describe("receiptFromSale", () => {
  const store = { name: "S", phone: null, address: null, receiptHeader: null, receiptFooter: null };
  const sale = (pricesIncludeTax: boolean): SaleRow => {
    const cart = emptyCart("c", "2026-10-30T10:00:00Z", { id: "u", memberId: "m", name: "Mona" });
    cart.lines.push({ key: "k", variant: variant({ unitPrice: 1140, taxRateBp: 1400 }), quantity: 1, discount: null, scale: null });
    const priced = priceCart(cart, pricesIncludeTax);
    return {
      clientUuid: "c", receiptNumber: "MAIN-R1-000001", receiptSeq: 1, createdAt: "2026-10-30T10:00:00Z", sellerMemberId: "m",
      sellerName: "Mona", cart, payments: [], subtotal: priced.subtotal, discountTotal: priced.discountTotal, taxTotal: priced.taxTotal,
      total: priced.total, changeDue: 0, pricesIncludeTax, stock: [], syncStatus: "pending",
    };
  };

  it("shows the line price as charged when VAT is included", () => {
    const r = receiptFromSale(sale(true), store, "Org", "R1", "ar");
    expect(r.lines[0]).toMatchObject({ gross: 1140, lineTotal: 1140 });
    expect(r).toMatchObject({ total: 1140, taxTotal: 140, receiptNumber: "MAIN-R1-000001", sellerName: "Mona" });
  });

  it("shows the pre-tax price when VAT was added on top", () => {
    const r = receiptFromSale(sale(false), store, "Org", "R1", "ar");
    expect(r.lines[0]).toMatchObject({ gross: 1140, lineTotal: 1300 });
    expect(r.total).toBe(1300);
  });

  it("prints the server's number when the sale was renumbered after a takeover", () => {
    expect(receiptFromSale({ ...sale(true), serverReceiptNumber: "MAIN-R1-000001/2" }, store, "Org", "R1", "ar").receiptNumber).toBe(
      "MAIN-R1-000001/2",
    );
  });
});
