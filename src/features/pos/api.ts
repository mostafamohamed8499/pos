"use client";

import { normalizeNumberInput } from "@/lib/numbers";
import { createClient } from "@/lib/supabase/client";
import type { Database, Json } from "@/types/database";
import type { Cart } from "./cart/cart-reducer";
import type { TenderLine } from "./payments";
import type { PosCustomer, PosVariant } from "./types";

// Sell-screen reads and the sale itself go straight from the browser with the user's
// session (RLS and security-definer RPCs apply). Server Actions run one at a time, which
// is too slow for scanning; and Phase 4's offline sync will call complete_order the same way.

const supabase = () => createClient();

type VariantRow = Database["public"]["Functions"]["pos_variants"]["Returns"][number];

function toVariant(r: Omit<VariantRow, "total_count">): PosVariant {
  return {
    variantId: r.variant_id,
    productId: r.product_id,
    nameAr: r.name_ar,
    nameEn: r.name_en,
    variantNameAr: r.variant_name_ar,
    variantNameEn: r.variant_name_en,
    sellBy: r.sell_by,
    unitPrice: (r.sell_by === "unit" ? r.price : r.price_per_kg) ?? 0,
    taxRateBp: r.tax_rate_bp,
    sku: r.sku,
    barcode: r.barcode,
    imagePath: r.image_path,
    categoryId: r.category_id,
    trackInventory: r.track_inventory,
    onHand: r.on_hand,
    threshold: r.low_stock_threshold,
  };
}

export const PAGE_SIZE = 48;

export async function searchVariants(
  storeId: string,
  opts: { query?: string; categoryId?: string | null; offset?: number },
): Promise<{ items: PosVariant[]; total: number }> {
  const { data, error } = await supabase().rpc("pos_variants", {
    p_store_id: storeId,
    p_query: opts.query?.trim() || undefined,
    p_category_id: opts.categoryId ?? undefined,
    p_limit: PAGE_SIZE,
    p_offset: opts.offset ?? 0,
  });
  if (error) throw error;
  return { items: data.map(toVariant), total: data[0]?.total_count ?? 0 };
}

export type CodeMatch = { variant: PosVariant; scaleGrams: number | null; scalePrice: number | null };

/** Exact barcode / SKU / scale label (parsed with the store's format on the server). */
export async function findCode(storeId: string, code: string): Promise<CodeMatch | null> {
  const { data, error } = await supabase().rpc("pos_find_code", { p_store_id: storeId, p_code: code });
  if (error) throw error;
  const row = data[0];
  return row ? { variant: toVariant(row), scaleGrams: row.scale_grams, scalePrice: row.scale_price } : null;
}

/** Current prices of the cart's variants (after the server reported price_changed). */
export async function refreshVariants(cart: Cart): Promise<PosVariant[]> {
  const ids = [...new Set(cart.lines.map((l) => l.variant.variantId))];
  const { data, error } = await supabase()
    .from("product_variants")
    .select("id, price, price_per_kg, product:products!inner(tax_rate_bp)")
    .in("id", ids);
  if (error) throw error;
  return cart.lines.flatMap((line) => {
    const row = data.find((r) => r.id === line.variant.variantId);
    if (!row) return [];
    const unitPrice = (line.variant.sellBy === "unit" ? row.price : row.price_per_kg) ?? 0;
    return [{ ...line.variant, unitPrice, taxRateBp: row.product.tax_rate_bp }];
  });
}

export type SaleResult = {
  orderId: string;
  receiptNumber: string;
  total: number;
  changeDue: number;
  replayed: boolean;
};

/** A refused sale: hint is the error key from complete_order (null = network/unknown). */
export class SaleError extends Error {
  constructor(
    readonly hint: string | null,
    readonly detail: string | null,
    /** Set when the server answered with an error: the outcome is known, unlike a network failure. */
    readonly code: string | null = null,
  ) {
    super(hint ?? code ?? "network");
  }
}

export function salePayload(
  cart: Cart,
  ctx: { storeId: string; registerId: string; shiftId: string },
  expectedTotal: number,
  payments: TenderLine[],
) {
  return {
    client_uuid: cart.clientUuid,
    store_id: ctx.storeId,
    register_id: ctx.registerId,
    shift_id: ctx.shiftId,
    customer_id: cart.customer?.id ?? null,
    note: cart.note.trim() || null,
    client_created_at: cart.startedAt,
    receipt_seq: null,
    order_discount: cart.orderDiscount,
    approval_id: cart.approvalId,
    lines: cart.lines.map((l) => ({
      variant_id: l.variant.variantId,
      quantity: l.quantity,
      unit_price: l.variant.unitPrice,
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

export async function completeOrder(payload: ReturnType<typeof salePayload>): Promise<SaleResult> {
  let res;
  try {
    res = await supabase().rpc("complete_order", { p_order: payload as unknown as Json });
  } catch {
    throw new SaleError(null, null);
  }
  // supabase-js reports a failed fetch as an error with an empty code: that's "network".
  if (res.error) throw new SaleError(res.error.hint || null, res.error.details || null, res.error.code || null);
  const r = res.data as { order_id: string; receipt_number: string; total: number; change_due: number; replayed: boolean };
  return {
    orderId: r.order_id,
    receiptNumber: r.receipt_number,
    total: r.total,
    changeDue: r.change_due,
    replayed: r.replayed,
  };
}

export type Approver = { memberId: string; name: string | null; role: "owner" | "manager" | "cashier" };

export async function listApprovers(storeId: string): Promise<Approver[]> {
  const { data, error } = await supabase().rpc("pos_approvers", { p_store_id: storeId });
  if (error) throw error;
  return data.map((r) => ({ memberId: r.member_id, name: r.full_name as string | null, role: r.role }));
}

export async function requestApproval(input: {
  storeId: string;
  clientUuid: string;
  approverMemberId: string;
  pin: string;
  amount: number;
}): Promise<{ ok: true; approvalId: string } | { ok: false; reason: string }> {
  const { data, error } = await supabase().rpc("request_discount_approval", {
    p_store_id: input.storeId,
    p_order_client_uuid: input.clientUuid,
    p_approver_member_id: input.approverMemberId,
    p_pin: input.pin,
    p_amount: input.amount,
  });
  if (error) return { ok: false, reason: error.hint || "network" };
  const r = data as { ok: boolean; approval_id?: string; reason?: string };
  return r.ok && r.approval_id ? { ok: true, approvalId: r.approval_id } : { ok: false, reason: r.reason ?? "wrong_pin" };
}

/** Records a manager-approved takeover of another user's held order (audit_log: held_order.resume). */
export async function approveHeldOrder(input: {
  storeId: string;
  cartUuid: string;
  ownerUserId: string;
  approverMemberId: string;
  pin: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { data, error } = await supabase().rpc("approve_held_order", {
    p_store_id: input.storeId,
    p_cart_uuid: input.cartUuid,
    p_owner_user_id: input.ownerUserId,
    p_approver_member_id: input.approverMemberId,
    p_pin: input.pin,
  });
  if (error) return { ok: false, reason: error.hint || "network" };
  const r = data as { ok: boolean; reason?: string };
  return r.ok ? { ok: true } : { ok: false, reason: r.reason ?? "wrong_pin" };
}

/** Phone prefix or name match, active customers of the org. */
export async function searchCustomers(orgId: string, query: string): Promise<PosCustomer[]> {
  const q = query.trim().replace(/[%_\\,()]/g, "");
  if (!q) return [];
  const digits = normalizeNumberInput(q).replace(/[\s-]/g, "");
  const filter = /^\+?\d+$/.test(digits) ? `phone.like.${digits.replace(/^\+?20/, "0")}%` : `name.ilike.%${q}%`;
  const { data, error } = await supabase()
    .from("customers")
    .select("id, name, phone")
    .eq("org_id", orgId)
    .eq("is_active", true)
    .or(filter)
    .order("name")
    .limit(10);
  if (error) throw error;
  return data;
}

export type ReceiptSummary = { id: string; receiptNumber: string; total: number; completedAt: string | null; status: string };

export async function recentReceipts(registerId: string): Promise<ReceiptSummary[]> {
  const { data, error } = await supabase()
    .from("orders")
    .select("id, receipt_number, total, completed_at, status")
    .eq("register_id", registerId)
    .neq("status", "open")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return data.map((o) => ({
    id: o.id,
    receiptNumber: o.receipt_number,
    total: o.total,
    completedAt: o.completed_at,
    status: o.status,
  }));
}

/** Everything a receipt shows, read back from the database (the source of truth). */
export async function loadOrderForReceipt(orderId: string) {
  const { data, error } = await supabase()
    .from("orders")
    .select(
      `id, receipt_number, status, subtotal, discount_total, tax_total, total, paid_total, change_due, completed_at, created_by,
       customer:customers(name, phone),
       register:registers(name),
       order_items(name_ar, name_en, sell_by, quantity, unit_price, discount_amount, tax_amount, line_total, sort_order),
       payments(method, amount, tendered_amount, change_amount, reference, kind)`,
    )
    .eq("id", orderId)
    .single();
  if (error) throw error;
  const { data: seller } = await supabase().from("profiles").select("full_name").eq("id", data.created_by).maybeSingle();
  return { ...data, sellerName: seller?.full_name ?? null };
}

export type OrderForReceipt = Awaited<ReturnType<typeof loadOrderForReceipt>>;
