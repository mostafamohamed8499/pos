"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAppContext, requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { parseEgp } from "@/lib/money";
import { parseQuantity, type SellBy } from "@/lib/quantity";

export type AdjustReason = "received" | "damaged" | "count" | "correction";

const adjustSchema = z.object({
  storeId: z.uuid(),
  variantId: z.uuid(),
  sellBy: z.enum(["unit", "weight"]),
  reason: z.enum(["received", "damaged", "count", "correction"]),
  quantity: z.string(),
  unitCost: z.string(),
  note: z.string().trim().max(500, "note"),
  clientUuid: z.uuid(),
});

export async function adjustStock(
  input: z.input<typeof adjustSchema>,
): Promise<ActionResult<{ onHand: number; changed: boolean }>> {
  await requireEditor();
  const parsed = adjustSchema.safeParse(input);
  if (!parsed.success) {
    return parsed.error.issues.some((i) => i.path[0] === "note")
      ? { ok: false, error: "validation", fieldErrors: { note: "note" } }
      : { ok: false, error: "unexpectedError" };
  }
  const { storeId, variantId, sellBy, reason, note, clientUuid } = parsed.data;

  const quantity = parseQuantity(parsed.data.quantity, sellBy as SellBy, { allowNegative: reason === "correction" });
  if (quantity === null) return { ok: false, error: "validation", fieldErrors: { quantity: "quantity" } };
  if ((reason === "received" || reason === "damaged") && quantity <= 0) {
    return { ok: false, error: "validation", fieldErrors: { quantity: "quantityPositive" } };
  }
  if (reason === "correction" && quantity === 0) {
    return { ok: false, error: "validation", fieldErrors: { quantity: "correctionZero" } };
  }

  let unitCost: number | null = null;
  if (reason === "received" && parsed.data.unitCost.trim()) {
    unitCost = parseEgp(parsed.data.unitCost);
    if (unitCost === null) return { ok: false, error: "validation", fieldErrors: { unitCost: "unitCost" } };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("adjust_stock", {
    p_store_id: storeId,
    p_variant_id: variantId,
    p_reason: reason,
    p_quantity: quantity,
    p_unit_cost: unitCost ?? undefined,
    p_note: note || undefined,
    p_client_uuid: clientUuid,
  });
  if (error) return fail(error);

  revalidatePath("/inventory");
  revalidatePath("/inventory/low-stock");
  revalidatePath("/products");
  const row = data[0];
  return ok({ onHand: row.on_hand, changed: row.qty_delta !== 0 });
}

export type MovementRow = {
  seq: number;
  id: string;
  createdAt: string;
  type: string;
  reasonCode: string | null;
  note: string | null;
  qtyDelta: number;
  balanceAfter: number;
  actorName: string | null;
};

const PAGE = 25;

/**
 * Movement history for one variant in one branch (RLS: branch access required), newest
 * first. Pages by ledger sequence (`beforeSeq`), so new movements arriving while the user
 * scrolls never shift or duplicate rows.
 */
export async function loadVariantHistory(
  storeId: string,
  variantId: string,
  beforeSeq: number | null = null,
): Promise<ActionResult<{ rows: MovementRow[]; total: number }>> {
  await requireAppContext();
  if (!z.uuid().safeParse(storeId).success || !z.uuid().safeParse(variantId).success) {
    return { ok: false, error: "unexpectedError" };
  }
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("variant_movements", {
    p_store_id: storeId,
    p_variant_id: variantId,
    p_limit: PAGE,
    p_before_seq: beforeSeq ?? undefined,
  });
  if (error) return fail(error);
  return ok({
    total: data[0]?.total_count ?? 0,
    rows: data.map((m) => ({
      seq: m.seq,
      id: m.id,
      createdAt: m.created_at,
      type: m.type,
      reasonCode: m.reason_code,
      note: m.note,
      qtyDelta: m.qty_delta,
      balanceAfter: m.balance_after,
      actorName: m.actor_name,
    })),
  });
}
