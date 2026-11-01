"use server";

import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { ACTIVE_ORG_COOKIE, ACTIVE_STORE_COOKIE, requireAppContext, requireEditor } from "@/lib/auth";
import { normalizePairingCode } from "@/lib/pairing-code";
import { createAdminClient, createInertAccount, deleteAccount } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { POS_REGISTER_COOKIE } from "@/features/pos/queries";
import {
  addStaffSchema,
  inviteSchema,
  pairingCodeSchema,
  pinKeySchema,
  staffError,
  transferSchema,
  updateStaffSchema,
} from "./schemas";

// Staff, invitations, pairing and ownership. Every rule (roles, branches, plan limits) is checked by
// the database RPCs; these actions re-validate input, re-check the session, and translate hints.

type Hinted = { code?: string; hint?: string | null } | null;

function refused(error: Hinted): { ok: false; error: string } {
  const key = staffError(error?.hint);
  if (key !== "unexpectedError") return { ok: false, error: key };
  return fail(error);
}

const YEAR = 60 * 60 * 24 * 365;

/** The client's address as the hosting platform saw it (not a header the client can prepend to). */
async function clientAddress(): Promise<string> {
  const h = await headers();
  const forwarded = h.get("x-forwarded-for")?.split(",").map((v) => v.trim()).filter(Boolean);
  return (h.get("x-vercel-forwarded-for") ?? h.get("x-real-ip") ?? forwarded?.at(-1) ?? "unknown").slice(0, 100);
}
const siteUrl = () => process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

/**
 * A PIN-only member (no email). The server makes an inert account for them, then add_staff (as the
 * signed-in owner/manager) checks every rule and links it; a refused account is deleted again.
 * The browser made the member key from the initial PIN (offline/keys.ts), as for set_my_pin.
 */
export async function addStaff(input: z.input<typeof addStaffSchema>): Promise<ActionResult<{ memberId: string }>> {
  const ctx = await requireEditor();
  const parsed = addStaffSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), String(i.message)]));
    return { ok: false, error: "validation", fieldErrors };
  }
  const { name, phone, role, storeIds, key } = parsed.data;
  let account: Awaited<ReturnType<typeof createInertAccount>>;
  try {
    account = await createInertAccount("staff", ctx.user.id, name);
  } catch {
    return { ok: false, error: "unexpectedError" };
  }
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("add_staff", {
    p_org_id: ctx.org.id,
    p_user_id: account.userId,
    p_name: name,
    p_phone: phone ?? "",
    p_role: role,
    p_store_ids: storeIds,
    p_pin: key.pin,
    p_secret: key.secret,
    p_wrapped: key.wrapped,
  });
  if (error) {
    await deleteAccount(account.userId);
    return refused(error);
  }
  revalidatePath("/staff");
  return ok({ memberId: data });
}

export async function updateStaff(input: z.input<typeof updateStaffSchema>): Promise<ActionResult> {
  await requireEditor();
  const parsed = updateStaffSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), String(i.message)]));
    return { ok: false, error: "validation", fieldErrors };
  }
  const supabase = await createClient();
  const { error } = await supabase.rpc("update_staff", {
    p_member_id: parsed.data.memberId,
    p_name: parsed.data.name ?? "",
    p_phone: parsed.data.phone ?? "",
    p_role: parsed.data.role,
    p_store_ids: parsed.data.storeIds,
  });
  if (error) return refused(error);
  revalidatePath("/staff");
  return ok();
}

export async function setStaffStatus(memberId: string, active: boolean): Promise<ActionResult> {
  await requireEditor();
  if (!z.uuid().safeParse(memberId).success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_staff_status", { p_member_id: memberId, p_active: active === true });
  if (error) return refused(error);
  revalidatePath("/staff");
  return ok();
}

export async function resetStaffPin(memberId: string, key: z.input<typeof pinKeySchema>): Promise<ActionResult> {
  await requireEditor();
  const parsed = pinKeySchema.safeParse(key);
  if (!z.uuid().safeParse(memberId).success || !parsed.success) return { ok: false, error: "weak_pin" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("reset_staff_pin", {
    p_member_id: memberId,
    p_pin: parsed.data.pin,
    p_secret: parsed.data.secret,
    p_wrapped: parsed.data.wrapped,
  });
  if (error) return refused(error);
  revalidatePath("/staff");
  return ok();
}

export async function transferOwnership(
  input: z.input<typeof transferSchema>,
): Promise<ActionResult> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner") return { ok: false, error: "forbidden" };
  const parsed = transferSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "confirm_mismatch" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("transfer_ownership", {
    p_org_id: ctx.org.id,
    p_member_id: parsed.data.memberId,
    p_confirm_name: parsed.data.confirmName,
    p_pin: parsed.data.pin,
  });
  if (error) return refused(error);
  const r = data as { ok: boolean; reason?: string };
  if (!r.ok) return { ok: false, error: staffError(r.reason) };
  revalidatePath("/", "layout");
  return ok();
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

/**
 * Sends the invitation link through Supabase Auth's mailer as a sign-in link (the template points at
 * /auth/confirm, which then opens /invite/<token>). A failed send still leaves the link to copy.
 */
async function sendInvitationEmail(email: string, token: string): Promise<boolean> {
  const anon = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, flowType: "implicit" },
  });
  const { error } = await anon.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true, emailRedirectTo: `${siteUrl()}/auth/confirm?next=/invite/${token}` },
  });
  return !error;
}

export async function inviteMember(
  input: z.input<typeof inviteSchema>,
): Promise<ActionResult<{ link: string; emailSent: boolean }>> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner") return { ok: false, error: "forbidden" };
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), String(i.message)]));
    return { ok: false, error: "validation", fieldErrors };
  }
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("create_invitation", {
    p_org_id: ctx.org.id,
    p_email: parsed.data.email,
    p_role: parsed.data.role,
    p_store_ids: parsed.data.role === "owner" ? [] : parsed.data.storeIds,
  });
  if (error) return refused(error);
  const { token, email } = data as { token: string; email: string };
  const emailSent = await sendInvitationEmail(email, token);
  revalidatePath("/staff");
  return ok({ link: `${siteUrl()}/invite/${token}`, emailSent });
}

export async function resendInvitation(id: string): Promise<ActionResult<{ link: string; emailSent: boolean }>> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner" || !z.uuid().safeParse(id).success) return { ok: false, error: "forbidden" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("resend_invitation", { p_id: id });
  if (error) return refused(error);
  const { token, email } = data as { token: string; email: string };
  const emailSent = await sendInvitationEmail(email, token);
  revalidatePath("/staff");
  return ok({ link: `${siteUrl()}/invite/${token}`, emailSent });
}

export async function revokeInvitation(id: string): Promise<ActionResult> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner" || !z.uuid().safeParse(id).success) return { ok: false, error: "forbidden" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_invitation", { p_id: id });
  if (error) return refused(error);
  revalidatePath("/staff");
  return ok();
}

const acceptSchema = z.object({
  token: z.string().min(20).max(100),
  password: z.string().min(8).max(200),
});

/**
 * The invitee joins. The session must come from the email link (accept_invitation checks it), and
 * they set the account's password here: an account someone pre-registered with the invitee's address
 * keeps neither its password nor its other sessions.
 */
export async function acceptInvitation(input: z.input<typeof acceptSchema>): Promise<ActionResult> {
  const parsed = acceptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "password" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("accept_invitation", { p_token: parsed.data.token });
  if (error) {
    const hint = error.hint ?? "";
    return { ok: false, error: hint.startsWith("invitation_") || hint === "already_member" || hint === "plan_limit_staff" ? hint : "unexpectedError" };
  }
  const { error: passwordError } = await supabase.auth.updateUser({ password: parsed.data.password });
  await supabase.auth.signOut({ scope: "others" });
  if (passwordError) return { ok: false, error: "password_not_set" };
  const jar = await cookies();
  jar.set(ACTIVE_ORG_COOKIE, (data as { org_id: string }).org_id, { path: "/", sameSite: "lax", httpOnly: true, maxAge: YEAR });
  jar.delete(ACTIVE_STORE_COOKIE);
  return ok();
}

/** Signed in with a password: sends this account a sign-in link that comes back to the invitation. */
export async function emailMeInvitationLink(token: string): Promise<ActionResult> {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return { ok: false, error: "invitation_invalid" };
  const supabase = await createClient();
  const { data } = await supabase.rpc("get_invitation", { p_token: token });
  const inv = data as { status?: string; email?: string; email_matches?: boolean } | null;
  if (inv?.status !== "pending" || !inv.email_matches || !inv.email) return { ok: false, error: "invitation_invalid" };
  return (await sendInvitationEmail(inv.email, token)) ? ok() : { ok: false, error: "unexpected" };
}

// ---------------------------------------------------------------------------
// Registers: pairing codes and devices
// ---------------------------------------------------------------------------

export async function createPairingCode(
  input: z.input<typeof pairingCodeSchema>,
): Promise<ActionResult<{ id: string; code: string; expiresAt: string }>> {
  await requireEditor();
  const parsed = pairingCodeSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0]), String(i.message)]));
    return { ok: false, error: "validation", fieldErrors };
  }
  const supabase = await createClient();
  const v = parsed.data;
  const { data, error } = await supabase.rpc("create_pairing_code", {
    p_store_id: v.storeId,
    p_register_id: "registerId" in v ? v.registerId : (null as unknown as string),
    p_name: "name" in v ? v.name : "",
    p_code: "code" in v ? v.code : "",
  });
  if (error?.hint === "code_taken") return { ok: false, error: "validation", fieldErrors: { code: "codeTaken" } };
  if (error) return refused(error);
  const r = data as { id: string; code: string; expires_at: string };
  revalidatePath("/settings/registers");
  return ok({ id: r.id, code: r.code, expiresAt: r.expires_at });
}

export async function revokePairingCode(id: string): Promise<ActionResult> {
  await requireEditor();
  if (!z.uuid().safeParse(id).success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_pairing_code", { p_id: id });
  if (error) return refused(error);
  revalidatePath("/settings/registers");
  return ok();
}

export async function unpairDevice(memberId: string, force = false): Promise<ActionResult<{ pendingCount?: number }>> {
  await requireEditor();
  if (!z.uuid().safeParse(memberId).success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("unpair_device", { p_member_id: memberId, p_force: force === true });
  if (error) return refused(error);
  const r = data as { ok: boolean; reason?: string; pending_count?: number };
  if (!r.ok) return { ok: false, error: "pending", fieldErrors: { pending: String(r.pending_count ?? 0) } };
  revalidatePath("/settings/registers");
  return ok({});
}

/**
 * A fresh browser becomes a register's till. No session needed: the code is the authorization.
 * The server makes a device account, redeem_pairing_code (service role) checks the code and links
 * it, then this browser is signed in as that device and remembers the register.
 */
export async function pairDevice(rawCode: string): Promise<ActionResult> {
  const code = normalizePairingCode(typeof rawCode === "string" ? rawCode : "");
  if (!code) return { ok: false, error: "pairing_code_invalid" };
  const clientKey = await clientAddress();
  const admin = createAdminClient();

  // Code and throttle first: a wrong guess never costs an account.
  const { data: pre } = await admin.rpc("pairing_precheck", { p_code: code, p_client_key: clientKey });
  const check = pre as { ok: boolean; reason?: string } | null;
  if (!check?.ok) return { ok: false, error: check?.reason ?? "unexpectedError" };

  let account: Awaited<ReturnType<typeof createInertAccount>>;
  try {
    account = await createInertAccount("device", null, "Till");
  } catch {
    return { ok: false, error: "unexpectedError" };
  }
  const { data, error } = await admin.rpc("redeem_pairing_code", {
    p_code: code,
    p_device_user_id: account.userId,
    p_client_key: clientKey,
  });
  const r = data as { ok: boolean; reason?: string; register_id?: string; store_id?: string } | null;
  if (error || !r?.ok) {
    await deleteAccount(account.userId);
    if (error) return refused(error);
    return { ok: false, error: r?.reason ?? "pairing_code_invalid" };
  }

  // Only this browser's session ends (never the user's other sessions or tills).
  const supabase = await createClient();
  await supabase.auth.signOut({ scope: "local" });
  const { error: signInError } = await supabase.auth.signInWithPassword({ email: account.email, password: account.password });
  if (signInError) {
    // Nobody could ever sign this device in: turn it off so the register can be paired again.
    await admin.from("org_members").update({ status: "disabled", deactivated_at: new Date().toISOString() }).eq("user_id", account.userId);
    return { ok: false, error: "unexpectedError" };
  }
  const jar = await cookies();
  const options = { path: "/", sameSite: "lax" as const, httpOnly: true, maxAge: YEAR };
  jar.set(POS_REGISTER_COOKIE, r.register_id!, options);
  jar.set(ACTIVE_STORE_COOKIE, r.store_id!, options);
  jar.delete(ACTIVE_ORG_COOKIE);
  return ok();
}
