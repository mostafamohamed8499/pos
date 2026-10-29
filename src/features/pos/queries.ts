import "server-only";
import { cookies } from "next/headers";
import type { AppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import type { PosContext } from "./types";

/** Device-local choice of register (one per browser). */
export const POS_REGISTER_COOKIE = "pos_register";

export type PosState =
  | { status: "setup" }
  | { status: "noShift"; storeName: string; register: { id: string; name: string } }
  | { status: "ready"; pos: PosContext };

/** Resolves the device's register, its open shift and everything the sell screen needs. */
export async function loadPosState(ctx: AppContext): Promise<PosState> {
  const registerId = (await cookies()).get(POS_REGISTER_COOKIE)?.value;
  if (!registerId) return { status: "setup" };

  const supabase = await createClient();
  const { data: register } = await supabase
    .from("registers")
    .select(
      "id, name, code, is_active, store:stores!inner(id, org_id, name, code, phone, address, receipt_header, receipt_footer, scale_barcode, is_active)",
    )
    .eq("id", registerId)
    .maybeSingle();
  if (
    !register?.is_active ||
    !register.store.is_active ||
    register.store.org_id !== ctx.org.id ||
    !ctx.stores.some((s) => s.id === register.store.id)
  ) {
    return { status: "setup" };
  }

  const { data: shift, error: shiftError } = await supabase
    .from("shifts")
    .select("id, opened_at, opened_by")
    .eq("register_id", register.id)
    .eq("status", "open")
    .maybeSingle();
  if (shiftError) throw shiftError;
  if (!shift) return { status: "noShift", storeName: register.store.name, register: { id: register.id, name: register.name } };

  const [orgRes, categoriesRes, openerRes] = await Promise.all([
    supabase.from("organizations").select("max_cashier_discount_bp, prices_include_tax").eq("id", ctx.org.id).single(),
    supabase
      .from("categories")
      .select("id, name_ar, name_en")
      .eq("org_id", ctx.org.id)
      .eq("is_active", true)
      .order("sort_order")
      .order("name_ar"),
    supabase.from("profiles").select("full_name").eq("id", shift.opened_by).maybeSingle(),
  ]);
  if (orgRes.error) throw orgRes.error;
  if (categoriesRes.error) throw categoriesRes.error;

  const s = register.store;
  return {
    status: "ready",
    pos: {
      orgId: ctx.org.id,
      orgName: ctx.org.name,
      role: ctx.role,
      store: {
        id: s.id,
        name: s.name,
        code: s.code,
        phone: s.phone,
        address: s.address,
        receiptHeader: s.receipt_header,
        receiptFooter: s.receipt_footer,
        scaleFormat: s.scale_barcode,
      },
      register: { id: register.id, name: register.name, code: register.code },
      shift: { id: shift.id, openedAt: shift.opened_at, openedByName: openerRes.data?.full_name ?? null },
      user: { id: ctx.user.id, name: ctx.user.fullName ?? ctx.user.email },
      maxCashierDiscountBp: orgRes.data.max_cashier_discount_bp,
      pricesIncludeTax: orgRes.data.prices_include_tax,
      categories: categoriesRes.data.map((c) => ({ id: c.id, nameAr: c.name_ar, nameEn: c.name_en })),
    },
  };
}

/** Active registers of the branches the user can access, grouped for the setup screen. */
export async function listRegisters(ctx: AppContext) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("registers")
    .select("id, name, code, store_id")
    .in(
      "store_id",
      ctx.stores.map((s) => s.id),
    )
    .eq("is_active", true)
    .order("code");
  if (error) throw error;
  return ctx.stores.map((store) => ({
    ...store,
    registers: data.filter((r) => r.store_id === store.id).map((r) => ({ id: r.id, name: r.name, code: r.code })),
  }));
}
