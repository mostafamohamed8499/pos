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
