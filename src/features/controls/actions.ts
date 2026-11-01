"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { requireAppContext, requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

const level = z.enum(["allow", "approve", "deny"]);
const limit = z.number().int().min(0).max(100_000_000_000).nullable();
const roleSchema = z.object({
  max_discount_bp: z.number().int().min(0).max(10000),
  refund: level,
  refund_limit: limit,
  return_no_receipt: level,
  void_line: level,
  void_cart: level,
  price_override: level,
  no_sale: level,
  reprint: level,
  view_shift_totals: level,
  cash_movement: level,
  cash_movement_limit: limit,
});
const permissionsSchema = z.object({
  roles: z.object({ manager: roleSchema, cashier: roleSchema }),
  settings: z.object({
    shift_variance_threshold: z.number().int().min(0).max(100_000_000),
    return_window_days: z.number().int().min(0).max(3650),
  }),
});

/** Owner only: the permission matrix and the shift/return settings, saved together (save_permissions checks too). */
export async function savePermissions(input: z.input<typeof permissionsSchema>): Promise<ActionResult> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner") return { ok: false, error: "forbidden" };
  const parsed = permissionsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_permissions", {
    p_org_id: ctx.org.id,
    p_roles: parsed.data.roles,
    p_settings: parsed.data.settings,
  });
  if (error) return fail(error);
  revalidatePath("/settings/permissions");
  return ok();
}

const approveSchema = z.object({ shiftId: z.uuid(), approverMemberId: z.uuid(), pin: z.string().regex(/^\d{4,6}$/) });

/** A drawer closed with a pending variance, approved later with an owner/manager PIN (server check). */
export async function approveVariance(input: z.input<typeof approveSchema>): Promise<ActionResult<{ reason: string | null }>> {
  await requireEditor();
  const parsed = approveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("approve_shift_variance", {
    p_shift_id: parsed.data.shiftId,
    p_approver_member_id: parsed.data.approverMemberId,
    p_pin: parsed.data.pin,
  });
  if (error) return fail(error);
  const r = data as { ok: boolean; reason?: string };
  revalidatePath(`/shifts/${parsed.data.shiftId}`);
  return ok({ reason: r.ok ? null : (r.reason ?? "wrong_pin") });
}
