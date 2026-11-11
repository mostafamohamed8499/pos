"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { PostgrestError } from "@supabase/supabase-js";
import { ok, type ActionResult } from "@/lib/action-result";
import { superAdminOrNull } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { deliverPendingEmails } from "@/lib/email-outbox";
import { getProvider } from "@/features/billing/providers";

// Super admin actions. Each RPC checks the MFA session (private.require_super_admin) and writes the
// platform.* audit row; these validate input and map hints to admin.errors.*.

const ADMIN_ERRORS = [
  "mfa_required", "reason_required", "not_pending", "not_approved", "bad_amount", "bad_days", "not_in_trial",
  "bad_date", "bad_discount", "bad_limits", "bad_features", "bad_plan", "bad_settings", "no_subscription", "quote_stale", "not_found",
];

function adminFail(error: PostgrestError | null): { ok: false; error: string } {
  const hint = error?.hint ?? "";
  if (ADMIN_ERRORS.includes(hint)) return { ok: false, error: hint };
  if (error?.code === "42501") return { ok: false, error: "forbidden" };
  return { ok: false, error: "unexpectedError" };
}

async function call(fn: string, args: Record<string, unknown>, paths: string[]): Promise<ActionResult> {
  if (!(await superAdminOrNull())) return { ok: false, error: "mfa_required" };
  const supabase = await createClient();
  const { error } = await supabase.rpc(fn as "admin_restore", args as never);
  if (error) return adminFail(error);
  await deliverPendingEmails().catch((e) => console.error("admin emails", e instanceof Error ? e.message : e));
  for (const p of paths) revalidatePath(p);
  return ok();
}

const uuid = z.uuid();
const reason = z.string().trim().min(3).max(500);

export async function approvePayment(paymentId: string): Promise<ActionResult> {
  if (!uuid.safeParse(paymentId).success) return { ok: false, error: "validation" };
  return call("admin_approve_payment", { p_payment_id: paymentId }, ["/admin/payments", "/admin"]);
}

export async function rejectPayment(paymentId: string, why: string): Promise<ActionResult> {
  if (!uuid.safeParse(paymentId).success) return { ok: false, error: "validation" };
  if (!reason.safeParse(why).success) return { ok: false, error: "reason_required" };
  return call("admin_reject_payment", { p_payment_id: paymentId, p_reason: why.trim() }, ["/admin/payments"]);
}

/** Refund through the payment's provider (manual: the admin transferred it back), then record it. */
export async function refundPayment(input: { paymentId: string; amount: number; note: string }): Promise<ActionResult> {
  // Checked before anything reaches the provider: only a super admin with MFA moves money back.
  if (!(await superAdminOrNull())) return { ok: false, error: "mfa_required" };
  const parsed = z.object({ paymentId: uuid, amount: z.number().int().positive(), note: z.string().max(500) }).safeParse(input);
  if (!parsed.success) return { ok: false, error: "bad_amount" };
  const supabase = await createClient();
  const { data: payment } = await supabase
    .from("billing_payments")
    .select("id, provider, provider_ref, status, total")
    .eq("id", parsed.data.paymentId)
    .maybeSingle();
  if (!payment) return { ok: false, error: "forbidden" };
  if (payment.status !== "approved") return { ok: false, error: "not_approved" };
  if (parsed.data.amount > payment.total) return { ok: false, error: "bad_amount" };
  const provider = getProvider(payment.provider);
  if (provider) {
    const res = await provider.refund({ paymentId: payment.id, providerRef: payment.provider_ref, amount: parsed.data.amount });
    if (res.kind === "failed") return { ok: false, error: "unexpectedError" };
  }
  return call("admin_refund_payment", { p_payment_id: payment.id, p_amount: parsed.data.amount, p_note: parsed.data.note },
    ["/admin/payments"]);
}

export async function extendTrial(orgId: string, days: number): Promise<ActionResult> {
  if (!uuid.safeParse(orgId).success || !Number.isInteger(days)) return { ok: false, error: "bad_days" };
  return call("admin_extend_trial", { p_org_id: orgId, p_days: days }, [`/admin/orgs/${orgId}`]);
}

export async function setComp(orgId: string, until: string | null, note: string): Promise<ActionResult> {
  if (!uuid.safeParse(orgId).success) return { ok: false, error: "validation" };
  if (until !== null && Number.isNaN(Date.parse(until))) return { ok: false, error: "bad_date" };
  return call("admin_set_comp", { p_org_id: orgId, p_until: until, p_note: note }, [`/admin/orgs/${orgId}`]);
}

export async function setDiscount(orgId: string, bp: number, until: string | null): Promise<ActionResult> {
  if (!uuid.safeParse(orgId).success || !Number.isInteger(bp)) return { ok: false, error: "bad_discount" };
  if (until !== null && Number.isNaN(Date.parse(until))) return { ok: false, error: "bad_discount" };
  return call("admin_set_discount", { p_org_id: orgId, p_bp: bp, p_until: until }, [`/admin/orgs/${orgId}`]);
}

export async function restrictOrg(orgId: string, why: string): Promise<ActionResult> {
  if (!uuid.safeParse(orgId).success) return { ok: false, error: "validation" };
  if (!reason.safeParse(why).success) return { ok: false, error: "reason_required" };
  return call("admin_restrict", { p_org_id: orgId, p_reason: why.trim() }, [`/admin/orgs/${orgId}`, "/admin/orgs"]);
}

export async function restoreOrg(orgId: string): Promise<ActionResult> {
  if (!uuid.safeParse(orgId).success) return { ok: false, error: "validation" };
  return call("admin_restore", { p_org_id: orgId }, [`/admin/orgs/${orgId}`, "/admin/orgs"]);
}

const limit = z.number().int().min(0).max(1_000_000).nullable();
const planSchema = z.object({
  code: z.string().regex(/^[a-z0-9_]{2,32}$/),
  name_ar: z.string().trim().min(1).max(100),
  name_en: z.string().trim().min(1).max(100),
  price_monthly: z.number().int().min(0),
  price_yearly: z.number().int().min(0),
  trial_days: z.number().int().min(0).max(90),
  limits: z.object({ max_stores: limit, max_registers: limit, max_users: limit, max_products: limit }),
  features: z.record(z.string().regex(/^[a-z][a-z0-9_]{1,40}$/), z.boolean()),
  is_active: z.boolean(),
  sort_order: z.number().int().min(0).max(1000),
});

export async function savePlan(input: z.input<typeof planSchema>): Promise<ActionResult> {
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "bad_plan" };
  // A null limit = unlimited: the key is left out.
  const limits = Object.fromEntries(Object.entries(parsed.data.limits).filter(([, v]) => v !== null));
  return call("admin_save_plan", { p_plan: { ...parsed.data, limits } }, ["/admin/plans"]);
}

const settingsSchema = z.object({
  payment_instructions: z.object({
    instapay: z.string().max(200),
    wallet: z.string().max(200),
    bank: z.object({ name: z.string().max(200), account: z.string().max(200), iban: z.string().max(200), holder: z.string().max(200) }),
    note_ar: z.string().max(2000),
    note_en: z.string().max(2000),
  }),
  vat_rate_bp: z.number().int().min(0).max(10000),
  grace_days: z.number().int().min(0).max(60),
  cancel_after_days: z.number().int().min(1).max(3650),
  seller: z.object({ name_ar: z.string().max(200), name_en: z.string().max(200), address: z.string().max(500), tax_id: z.string().max(100) }),
});

export async function savePlatformSettings(input: z.input<typeof settingsSchema>): Promise<ActionResult> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "bad_settings" };
  return call("admin_save_platform_settings", { p_settings: parsed.data }, ["/admin/settings"]);
}

/** Queue an undelivered email again now, with a fresh set of tries (audited as platform.email_retry). */
export async function retryEmail(id: string): Promise<ActionResult> {
  if (!uuid.safeParse(id).success) return { ok: false, error: "unexpectedError" };
  return call("admin_retry_email", { p_id: id }, ["/admin/emails"]);
}
