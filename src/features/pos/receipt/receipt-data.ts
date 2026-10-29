import type { OrderForReceipt } from "../api";
import type { PaymentMethod } from "../payments";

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
