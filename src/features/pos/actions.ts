"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ACTIVE_STORE_COOKIE, requireAppContext, requireEditor } from "@/lib/auth";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { normalizeNumberInput } from "@/lib/numbers";
import { printSettingsSchema } from "@/lib/print-settings";
import { isValidScaleFormat } from "@/lib/scale-barcode";
import { createClient as createStatelessClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/types/database";
import { POS_REGISTER_COOKIE } from "./queries";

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
  if (error?.hint === "plan_limit_registers") return { ok: false, error: "planLimitRegisters" };
  if (error) return fail(error);
  revalidatePath("/sell/setup");
  return ok({ id: data.id });
}

const settingsSchema = z.object({
  maxDiscountPercent: z.string().optional(),
  scaleFormat: z.unknown().optional(),
});

/** Owner: cashier discount limit (the matrix's cashier row). Owner/manager: scale label format of the active branch. */
export async function savePosSettings(input: z.input<typeof settingsSchema>): Promise<ActionResult> {
  const ctx = await requireEditor();
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();

  if (parsed.data.maxDiscountPercent !== undefined) {
    if (ctx.role !== "owner") return { ok: false, error: "forbidden" };
    const bp = percentToBp(parsed.data.maxDiscountPercent);
    if (bp === null) return { ok: false, error: "validation", fieldErrors: { maxDiscount: "percent" } };
    const { error } = await supabase.rpc("save_permissions", {
      p_org_id: ctx.org.id,
      p_roles: { cashier: { max_discount_bp: bp } },
      p_settings: {},
    });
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

/** Owner/manager: the hour (0–6, Cairo time) the active branch's business day starts at. Reports follow it. */
export async function setDayCutoff(input: { hour: number }): Promise<ActionResult> {
  const ctx = await requireEditor();
  const hour = z.number().int().min(0).max(6).safeParse(input?.hour);
  if (!hour.success) return { ok: false, error: "validation" };
  if (!ctx.store) return { ok: false, error: "forbidden" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_store_day_cutoff", { p_store_id: ctx.store.id, p_hour: hour.data });
  if (error) return fail(error);
  revalidatePath("/settings/pos");
  revalidatePath("/reports", "layout");
  return ok();
}

/** Owner/manager: a register's printer settings (paper, cutter, copies, drawer, logo, footer). The till gets them at its next pull. */
export async function saveRegisterPrintSettings(registerId: string, input: unknown): Promise<ActionResult> {
  await requireEditor();
  const id = z.uuid().safeParse(registerId);
  const settings = printSettingsSchema.safeParse(input);
  if (!id.success || !settings.success) return { ok: false, error: "validation" };
  const supabase = await createClient();
  // The RPC checks the caller's branch and validates again.
  const { error } = await supabase.rpc("set_register_print_settings", { p_register_id: id.data, p_settings: settings.data });
  if (error) return error.hint === "invalid_print_settings" ? { ok: false, error: "validation" } : fail(error);
  revalidatePath("/settings/registers");
  return ok();
}

/** "12.5" → 1250 basis points (0–100%, up to 2 decimals). */
function percentToBp(input: string): number | null {
  const s = normalizeNumberInput(input);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const bp = Math.round(Number(s) * 100);
  return bp <= 10000 ? bp : null;
}

const pinSchema = z.object({
  pin: z.string().regex(/^\d{6}$/),
  secret: z.string().min(40).max(64),
  wrapped: z.object({ salt: z.string().max(64), iv: z.string().max(64), ct: z.string().max(200), iter: z.number().int().min(100_000) }),
});

/**
 * Any member sets their own PIN. The browser sends a new member key with it (offline/keys.ts):
 * the secret the server keeps, and its PIN-wrapped copy for the branch's tills.
 */
export async function setMyPin(input: z.input<typeof pinSchema>): Promise<ActionResult<{ keyId: string }>> {
  const ctx = await requireAppContext();
  const parsed = pinSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation", fieldErrors: { pin: "weakPin" } };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("set_my_pin", {
    p_org_id: ctx.org.id,
    p_pin: parsed.data.pin,
    p_secret: parsed.data.secret,
    p_wrapped: parsed.data.wrapped,
  });
  if (error?.hint === "weak_pin") return { ok: false, error: "validation", fieldErrors: { pin: "weakPin" } };
  if (error) return fail(error);
  revalidatePath("/settings/pos");
  return ok({ keyId: data });
}

const forgotPinSchema = pinSchema.extend({
  memberId: z.uuid(),
  /** Needed when the person isn't the one signed in on this till (a paired till, another user's session). */
  email: z.email().max(254).optional(),
  password: z.string().min(1).max(200),
});

/**
 * Forgot PIN on the lock screen: an owner or manager re-enters their account password and chooses a
 * new PIN. The password is checked by a fresh sign-in that lives only for this call (never the
 * till's own session), and the database accepts the reset only from such a just-made password
 * session (reset_my_pin_with_password), for that same member. Cashiers are reset by a manager.
 */
export async function resetPinWithPassword(input: z.input<typeof forgotPinSchema>): Promise<ActionResult<{ keyId: string }>> {
  const ctx = await requireAppContext();
  const parsed = forgotPinSchema.safeParse(input);
  if (!parsed.success) {
    const weak = parsed.error.issues.some((i) => i.path[0] === "pin");
    return { ok: false, error: weak ? "weak_pin" : "validation" };
  }
  // Before any password is tried: the person picked must be an owner/manager of this org, the email
  // (asked when they aren't the one signed in here) must be theirs, and tries are throttled.
  const supabase = await createClient();
  const pre = await supabase.rpc("forgot_pin_precheck", {
    p_org_id: ctx.org.id,
    p_member_id: parsed.data.memberId,
    // Empty for the signed-in person (the function only needs it for someone else).
    p_email: parsed.data.email ?? "",
  });
  const answer = pre.data as { ok: boolean; reason?: string } | null;
  if (pre.error || !answer) return { ok: false, error: "unexpected" };
  if (!answer.ok) return { ok: false, error: answer.reason ?? "unexpected" };
  const email = parsed.data.email ?? ctx.user.email;
  if (!email) return { ok: false, error: "email_required" };
  const register = (await cookies()).get(POS_REGISTER_COOKIE)?.value ?? null;

  const fresh = createStatelessClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const signIn = await fresh.auth.signInWithPassword({ email, password: parsed.data.password });
  if (signIn.error || !signIn.data.session) {
    return { ok: false, error: signIn.error?.status === 429 ? "too_many_attempts" : "wrong_password" };
  }
  try {
    const { data, error } = await fresh.rpc("reset_my_pin_with_password", {
      p_org_id: ctx.org.id,
      p_member_id: parsed.data.memberId,
      p_pin: parsed.data.pin,
      p_secret: parsed.data.secret,
      p_wrapped: parsed.data.wrapped,
      p_context: { session_user_id: ctx.user.id, register_id: register },
    });
    if (error) {
      const known = ["weak_pin", "ask_manager", "reauth_required"];
      // not_this_person can't happen after the precheck (the email is the member's); never say more than "wrong".
      return { ok: false, error: known.includes(error.hint ?? "") ? error.hint! : error.hint === "not_this_person" ? "wrong_password" : "unexpected" };
    }
    revalidatePath("/settings/pos");
    return ok({ keyId: data });
  } finally {
    // Only the session made above; the till's own session is untouched.
    await fresh.auth.signOut({ scope: "local" }).catch(() => {});
  }
}
