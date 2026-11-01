"use server";

import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { ACTIVE_ORG_COOKIE, ACTIVE_STORE_COOKIE, requireAppContext, requireEditor } from "@/lib/auth";
import { normalizePairingCode } from "@/lib/pairing-code";
import { sendEmail } from "@/lib/email";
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
import { invitationEmail, ownerNoticeEmail } from "./emails";
import { lookupInvitation, tokenSchema } from "./invitations";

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
  const { data, error } = await supabase.rpc("update_staff", {
    p_member_id: parsed.data.memberId,
    p_name: parsed.data.name ?? "",
    p_phone: parsed.data.phone ?? "",
    p_role: parsed.data.role,
    p_store_ids: parsed.data.storeIds,
    p_pin: parsed.data.pin ?? "",
  });
  return afterOwnerRule(data, error);
}

/** Deactivating another owner needs the acting owner's PIN (the database checks it). */
export async function setStaffStatus(memberId: string, active: boolean, pin?: string): Promise<ActionResult> {
  await requireEditor();
  if (!z.uuid().safeParse(memberId).success || (pin !== undefined && !/^\d{4,6}$/.test(pin))) {
    return { ok: false, error: "unexpectedError" };
  }
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("set_staff_status", {
    p_member_id: memberId,
    p_active: active === true,
    p_pin: pin ?? "",
  });
  return afterOwnerRule(data, error);
}

/** {ok} or {ok: false, reason} from the owner rules; then the queued owner notices go out. */
async function afterOwnerRule(data: unknown, error: Hinted): Promise<ActionResult> {
  if (error) return refused(error);
  const r = data as { ok: boolean; reason?: string } | null;
  if (r && !r.ok) {
    revalidatePath("/staff");
    return { ok: false, error: staffError(r.reason) };
  }
  // The change is committed: a mail problem never turns it into a reported failure (it stays queued).
  try {
    await deliverPendingEmails();
  } catch (e) {
    console.error("owner notices not sent", e instanceof Error ? e.message : e);
  }
  revalidatePath("/staff");
  return ok();
}

/**
 * Sends what the database queued (private.email_outbox, written with the change it reports). An
 * email that fails stays queued (up to 5 tries) and goes with the next owner change.
 */
async function deliverPendingEmails() {
  const admin = createAdminClient();
  const { data } = await admin.rpc("claim_pending_emails", { p_limit: 20 });
  for (const e of data ?? []) {
    const d = e.data as { actor_name?: string | null; owner_name?: string | null; new_role?: "manager" | "cashier" | null; at?: string };
    const sent = await sendEmail(
      ownerNoticeEmail({
        to: e.to_email,
        orgName: e.org_name,
        kind: e.kind as "owner_demoted" | "owner_deactivated" | "owner_added",
        actorName: d.actor_name ?? null,
        ownerName: d.owner_name ?? null,
        newRole: d.new_role ?? null,
        at: d.at ?? new Date().toISOString(),
      }),
    );
    await admin.rpc("mark_email_sent", { p_id: e.id, p_error: sent ? undefined : "smtp" });
  }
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

type InvitationSecrets = { token: string; verify: string; email: string; role: "owner" | "manager"; org_name: string; expires_at: string };

/**
 * The app emails the invitation itself (no auth account is made for the address). The emailed link
 * carries `v`, a second secret only the mailbox gets: the owner's copyable link leaves it out.
 */
async function sendInvitationEmail(inv: InvitationSecrets): Promise<boolean> {
  const link = `${siteUrl()}/invite/${inv.token}?v=${inv.verify}`;
  return sendEmail(invitationEmail({ to: inv.email, orgName: inv.org_name, role: inv.role, link, expiresAt: inv.expires_at }));
}

/** A sign-in link from Supabase Auth to an account that already exists (never creates one). */
async function sendSignInLink(email: string, token: string): Promise<boolean> {
  const anon = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, flowType: "implicit" },
  });
  const { error } = await anon.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: false, emailRedirectTo: `${siteUrl()}/auth/confirm?next=/invite/${token}` },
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
    p_pin: parsed.data.role === "owner" ? (parsed.data.pin ?? "") : "",
  });
  if (error) return refused(error);
  const r = data as { ok: boolean; reason?: string };
  if (!r.ok) return { ok: false, error: staffError(r.reason) };
  const inv = data as InvitationSecrets;
  const emailSent = await sendInvitationEmail(inv);
  revalidatePath("/staff");
  return ok({ link: `${siteUrl()}/invite/${inv.token}`, emailSent });
}

export async function resendInvitation(id: string): Promise<ActionResult<{ link: string; emailSent: boolean }>> {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner" || !z.uuid().safeParse(id).success) return { ok: false, error: "forbidden" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("resend_invitation", { p_id: id });
  if (error) return refused(error);
  const inv = data as InvitationSecrets;
  const emailSent = await sendInvitationEmail(inv);
  revalidatePath("/staff");
  return ok({ link: `${siteUrl()}/invite/${inv.token}`, emailSent });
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
  // The password and the other sessions go first: no membership for an account whose old password
  // (someone may have pre-registered the address) still works.
  const { error: passwordError } = await supabase.auth.updateUser({ password: parsed.data.password });
  if (passwordError) return { ok: false, error: "password_not_set" };
  await supabase.auth.signOut({ scope: "others" });
  const { data, error } = await supabase.rpc("accept_invitation", { p_token: parsed.data.token });
  if (error) {
    const hint = error.hint ?? "";
    return { ok: false, error: hint.startsWith("invitation_") || hint === "already_member" || hint === "plan_limit_staff" ? hint : "unexpectedError" };
  }
  const jar = await cookies();
  jar.set(ACTIVE_ORG_COOKIE, (data as { org_id: string }).org_id, { path: "/", sameSite: "lax", httpOnly: true, maxAge: YEAR });
  jar.delete(ACTIVE_STORE_COOKIE);
  return ok();
}

/**
 * The invitee's way in, emailed to the invited address only: an existing account gets a Supabase
 * sign-in link; a new address gets a fresh invitation link with the email-only secret (no account).
 */
export async function emailMeInvitationLink(token: string): Promise<ActionResult> {
  if (!tokenSchema.safeParse(token).success) return { ok: false, error: "invitation_invalid" };
  const inv = await lookupInvitation(token, null);
  if (inv.status !== "pending" || !inv.email) return { ok: false, error: "invitation_invalid" };
  if (inv.has_account) return (await sendSignInLink(inv.email, token)) ? ok() : { ok: false, error: "unexpected" };
  const { data, error } = await createAdminClient().rpc("new_invitation_verification", { p_token: token });
  if (error) return { ok: false, error: error.hint === "too_soon" || error.hint === "too_many_emails" ? error.hint : "invitation_invalid" };
  const fresh = data as Omit<InvitationSecrets, "token">;
  return (await sendInvitationEmail({ ...fresh, token })) ? ok() : { ok: false, error: "unexpected" };
}

const newAccountSchema = z.object({
  token: tokenSchema,
  verify: z.string().min(20).max(100),
  name: z.string().trim().min(2).max(100),
  password: z.string().min(8).max(200),
});

/**
 * A new address accepts: only from the emailed link (verify), and only now is the account made.
 * accept_invitation_new_account checks the link again and links the account; refused, it's deleted.
 */
export async function acceptInvitationNewAccount(input: z.input<typeof newAccountSchema>): Promise<ActionResult> {
  const parsed = newAccountSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.path[0] === "name" ? "name" : "password" };
  const { token, verify, name, password } = parsed.data;
  const inv = await lookupInvitation(token, verify);
  if (inv.status !== "pending" || !inv.email) return { ok: false, error: `invitation_${inv.status === "accepted" ? "used" : inv.status === "expired" ? "expired" : "invalid"}` };
  if (!inv.verified) return { ok: false, error: "invitation_reauth" };
  if (inv.has_account) return { ok: false, error: "has_account" };

  const admin = createAdminClient();
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email: inv.email,
    password,
    email_confirm: true, // the emailed link (verify) proved the mailbox
    user_metadata: { full_name: name },
  });
  if (createError || !created.user) {
    const code = createError?.code;
    return { ok: false, error: code === "weak_password" ? "password" : code === "email_exists" ? "has_account" : "unexpectedError" };
  }
  const { data, error } = await admin.rpc("accept_invitation_new_account", {
    p_token: token,
    p_verify: verify,
    p_user_id: created.user.id,
  });
  if (error) {
    // Delete only on a refusal: without an answer the accept may have committed.
    const { data: joined } = await admin.from("org_members").select("id").eq("user_id", created.user.id).maybeSingle();
    if (!joined) await deleteAccount(created.user.id);
    const hint = error.hint ?? "";
    return { ok: false, error: hint.startsWith("invitation_") || hint === "plan_limit_staff" ? hint : "unexpectedError" };
  }

  const supabase = await createClient();
  await supabase.auth.signOut({ scope: "local" });
  await supabase.auth.signInWithPassword({ email: inv.email, password });
  const jar = await cookies();
  jar.set(ACTIVE_ORG_COOKIE, (data as { org_id: string }).org_id, { path: "/", sameSite: "lax", httpOnly: true, maxAge: YEAR });
  jar.delete(ACTIVE_STORE_COOKIE);
  return ok();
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
