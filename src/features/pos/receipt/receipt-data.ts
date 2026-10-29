import type { OrderForReceipt } from "../api";
import { lineGross } from "../cart/cart-reducer";
import type { SaleRow } from "../offline/db";
import type { PaymentMethod } from "../payments";
import { priceOrder } from "@/lib/pricing";

// Printer-independent receipt content. The 80 mm HTML view renders it today; an ESC/POS
// encoder can render the same data later without touching the sale flow.

export type ReceiptLine = {
  name: string;
  sellBy: "unit" | "weight";
  /** Pieces or grams. */
  quantity: number;
  /** Per piece or per kg. */
  unitPrice: number;
  gross: number;
  discount: number;
  lineTotal: number;
};

export type ReceiptData = {
  orgName: string;
  storeName: string;
  storePhone: string | null;
  storeAddress: string | null;
  header: string | null;
  footer: string | null;
  receiptNumber: string;
  completedAt: string | null;
  registerName: string | null;
  sellerName: string | null;
  customer: { name: string; phone: string | null } | null;
  voided: boolean;
  lines: ReceiptLine[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  payments: Array<{ method: PaymentMethod; amount: number; tendered: number | null; reference: string | null }>;
  changeDue: number;
};

export type ReceiptStore = {
  name: string;
  phone: string | null;
  address: string | null;
  receiptHeader: string | null;
  receiptFooter: string | null;
};

export function receiptFromOrder(
  order: OrderForReceipt,
  store: ReceiptStore,
  orgName: string,
  locale: "ar" | "en",
): ReceiptData {
  // Tax was added on top iff the total exceeds subtotal − discounts (read from the order,
  // not today's org setting, so reprints of old receipts stay right).
  const pricesIncludeTax = order.total === order.subtotal - order.discount_total;
  const lines = [...order.order_items]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((i) => ({
      name: (locale === "en" && i.name_en) || i.name_ar,
      sellBy: i.sell_by,
      quantity: i.quantity,
      unitPrice: i.unit_price,
      // line_total is after discounts (and includes tax added on top, if any).
      gross: i.line_total + i.discount_amount - (pricesIncludeTax ? 0 : i.tax_amount),
      discount: i.discount_amount,
      lineTotal: i.line_total,
    }));
  return {
    orgName,
    storeName: store.name,
    storePhone: store.phone,
    storeAddress: store.address,
    header: store.receiptHeader,
    footer: store.receiptFooter,
    receiptNumber: order.receipt_number,
    completedAt: order.completed_at,
    registerName: order.register?.name ?? null,
    sellerName: order.sellerName,
    customer: order.customer ? { name: order.customer.name, phone: order.customer.phone } : null,
    voided: order.status === "voided",
    lines,
    subtotal: order.subtotal,
    discountTotal: order.discount_total,
    taxTotal: order.tax_total,
    total: order.total,
    payments: order.payments
      .filter((p) => p.kind === "sale")
      .map((p) => ({
        method: p.method as PaymentMethod,
        amount: p.amount,
        tendered: p.tendered_amount,
        reference: p.reference,
      })),
    changeDue: order.change_due,
  };
}

/**
 * A receipt from the sale as recorded on this till (the receipt prints before, and whether or not,
 * the server has it). Same numbers as complete_order: pricing.ts mirrors private.price_order.
 */
export function receiptFromSale(
  sale: SaleRow,
  store: ReceiptStore,
  orgName: string,
  registerName: string,
  locale: "ar" | "en",
): ReceiptData {
  const priced = priceOrder(
    sale.cart.lines.map((l) => ({ gross: lineGross(l), taxRateBp: l.variant.taxRateBp, discount: l.discount })),
    sale.cart.orderDiscount,
    sale.pricesIncludeTax,
  );
  return {
    orgName,
    storeName: store.name,
    storePhone: store.phone,
    storeAddress: store.address,
    header: store.receiptHeader,
    footer: store.receiptFooter,
    receiptNumber: sale.serverReceiptNumber ?? sale.receiptNumber,
    completedAt: sale.createdAt,
    registerName,
    sellerName: sale.sellerName,
    customer: sale.cart.customer ? { name: sale.cart.customer.name, phone: sale.cart.customer.phone } : null,
    voided: false,
    lines: sale.cart.lines.map((l, i) => {
      const p = priced.lines[i];
      const v = l.variant;
      const name = (locale === "en" && v.nameEn) || v.nameAr;
      const variant = (locale === "en" && v.variantNameEn) || v.variantNameAr;
      return {
        name: variant ? `${name} - ${variant}` : name,
        sellBy: v.sellBy,
        quantity: l.quantity,
        unitPrice: v.unitPrice,
        gross: p.gross,
        discount: p.lineDiscount + p.orderDiscountShare,
        lineTotal: p.lineTotal,
      };
    }),
    subtotal: sale.subtotal,
    discountTotal: sale.discountTotal,
    taxTotal: sale.taxTotal,
    total: sale.total,
    payments: sale.payments.map((p) => ({ method: p.method, amount: p.amount, tendered: p.tendered, reference: p.reference })),
    changeDue: sale.changeDue,
  };
}
