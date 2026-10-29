"use client";

import { createClient } from "@/lib/supabase/client";

// Phase 4: the sell screen reads its catalog, customers and receipts from the till's own
// database (offline/), and every write goes through the outbox (offline/outbox.ts). What is
// left here reads the server directly.

export const PAGE_SIZE = 48;

/** Everything a receipt shows, read back from the database (an order that isn't on this till). */
export async function loadOrderForReceipt(orderId: string) {
  const supabase = createClient();
  const { data, error } = await supabase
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
  const { data: seller } = await supabase.from("profiles").select("full_name").eq("id", data.created_by).maybeSingle();
  return { ...data, sellerName: seller?.full_name ?? null };
}

export type OrderForReceipt = Awaited<ReturnType<typeof loadOrderForReceipt>>;
