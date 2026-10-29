"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ACTIVE_STORE_COOKIE, requireAppContext, requireEditor } from "@/lib/auth";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { parseEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import { normalizePhone } from "@/lib/phone";
import { isValidScaleFormat } from "@/lib/scale-barcode";
import { createClient } from "@/lib/supabase/server";
import { POS_REGISTER_COOKIE } from "./queries";
import type { PosCustomer } from "./types";

const YEAR = 60 * 60 * 24 * 365;

/** Remembers the register on this device and makes its branch the active one. */
export async function setRegister(registerId: string): Promise<ActionResult> {
  const ctx = await requireAppContext();
  if (!z.uuid().safeParse(registerId).success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();
  const { data } = await supabase.from("registers").select("store_id, is_active").eq("id", registerId).maybeSingle();
  if (!data?.is_active || !ctx.stores.some((s) => s.id === data.store_id)) return { ok: false, error: "forbidden" };

  const jar = await cookies();
  const options = { path: "/", sameSite: "lax" as const, httpOnly: true, maxAge: YEAR };
  jar.set(POS_REGISTER_COOKIE, registerId, options);
  jar.set(ACTIVE_STORE_COOKIE, data.store_id, options);
  return ok();
}

const registerSchema = z.object({
  storeId: z.uuid(),
  name: z.string().trim().min(1, "name").max(100, "name"),
  code: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{1,10}$/, "code")),
});

export async function createRegister(input: z.input<typeof registerSchema>): Promise<ActionResult<{ id: string }>> {
  await requireEditor();
  const parsed = registerSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), String(i.message)]));
    return { ok: false, error: "validation", fieldErrors };
  }
  const supabase = await createClient();
  const { data: store } = await supabase.from("stores").select("org_id").eq("id", parsed.data.storeId).maybeSingle();
  if (!store) return { ok: false, error: "forbidden" };
  const { data, error } = await supabase
    .from("registers")
    .insert({ org_id: store.org_id, store_id: parsed.data.storeId, name: parsed.data.name, code: parsed.data.code })
    .select("id")
    .single();
  if (error?.code === "23505") return { ok: false, error: "validation", fieldErrors: { code: "codeTaken" } };
  if (error) return fail(error);
  revalidatePath("/sell/setup");
  return ok({ id: data.id });
}

const openShiftSchema = z.object({ registerId: z.uuid(), openingCash: z.string(), clientUuid: z.uuid() });

export async function openShift(input: z.input<typeof openShiftSchema>): Promise<ActionResult> {
  await requireAppContext();
  const parsed = openShiftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "unexpectedError" };
  const cash = parsed.data.openingCash.trim() === "" ? 0 : parseEgp(parsed.data.openingCash);
  if (cash === null) return { ok: false, error: "validation", fieldErrors: { openingCash: "amount" } };

  const supabase = await createClient();
  const { error } = await supabase.rpc("open_shift", {
    p_register_id: parsed.data.registerId,
    p_opening_cash: cash,
    p_client_uuid: parsed.data.clientUuid,
  });
  if (error) return fail(error);
  revalidatePath("/sell");
  return ok();
}

const customerSchema = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1, "name").max(200, "name"),
  phone: z.string(),
});

/** Quick add from the sell screen. A phone already on file returns that customer. */
export async function addCustomer(
  input: z.input<typeof customerSchema>,
): Promise<ActionResult<{ customer: PosCustomer; existing: boolean }>> {
  const ctx = await requireAppContext();
  const parsed = customerSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation", fieldErrors: { name: "name" } };
  const phone = parsed.data.phone.trim() ? normalizePhone(parsed.data.phone) : null;
  if (parsed.data.phone.trim() && !phone) return { ok: false, error: "validation", fieldErrors: { phone: "phone" } };

  const supabase = await createClient();
  if (phone) {
    const { data: existing } = await supabase
      .from("customers")
      .select("id, name, phone")
      .eq("org_id", ctx.org.id)
      .eq("phone", phone)
      .maybeSingle();
    if (existing) return ok({ customer: existing, existing: true });
  }
  // Client-chosen id: a retried request after a lost response finds its own row.
  const { data: mine } = await supabase.from("customers").select("id, name, phone").eq("id", parsed.data.id).maybeSingle();
  if (mine) return ok({ customer: mine, existing: false });

  const { data, error } = await supabase
    .from("customers")
    .insert({ id: parsed.data.id, org_id: ctx.org.id, name: parsed.data.name, phone })
    .select("id, name, phone")
    .single();
  if (error) return fail(error);
  return ok({ customer: data, existing: false });
}

const settingsSchema = z.object({
  maxDiscountPercent: z.string().optional(),
  scaleFormat: z.unknown().optional(),
});

/** Owner: cashier discount limit. Owner/manager: scale label format of the active branch. */
export async function savePosSettings(input: z.input<typeof settingsSchema>): Promise<ActionResult> {
  const ctx = await requireEditor();
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();

  if (parsed.data.maxDiscountPercent !== undefined) {
    if (ctx.role !== "owner") return { ok: false, error: "forbidden" };
    const bp = percentToBp(parsed.data.maxDiscountPercent);
    if (bp === null) return { ok: false, error: "validation", fieldErrors: { maxDiscount: "percent" } };
    const { error } = await supabase.from("organizations").update({ max_cashier_discount_bp: bp }).eq("id", ctx.org.id);
    if (error) return fail(error);
  }

  if (parsed.data.scaleFormat !== undefined) {
    if (!ctx.store) return { ok: false, error: "forbidden" };
    if (!isValidScaleFormat(parsed.data.scaleFormat)) {
      return { ok: false, error: "validation", fieldErrors: { scaleFormat: "scaleFormat" } };
    }
    const { error } = await supabase
      .from("stores")
      .update({ scale_barcode: parsed.data.scaleFormat })
      .eq("id", ctx.store.id);
    if (error) return fail(error);
  }

  revalidatePath("/settings/pos");
  return ok();
}

/** "12.5" → 1250 basis points (0–100%, up to 2 decimals). */
function percentToBp(input: string): number | null {
  const s = normalizeNumberInput(input);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const bp = Math.round(Number(s) * 100);
  return bp <= 10000 ? bp : null;
}

export async function setMyPin(pin: string): Promise<ActionResult> {
  const ctx = await requireEditor();
  if (!/^\d{4,6}$/.test(pin)) return { ok: false, error: "validation", fieldErrors: { pin: "weakPin" } };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_my_pin", { p_org_id: ctx.org.id, p_pin: pin });
  if (error?.hint === "weak_pin") return { ok: false, error: "validation", fieldErrors: { pin: "weakPin" } };
  if (error) return fail(error);
  revalidatePath("/settings/pos");
  return ok();
}
