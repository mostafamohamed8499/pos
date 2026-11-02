"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { PostgrestError } from "@supabase/supabase-js";
import { ok, type ActionFieldError, type ActionResult } from "@/lib/action-result";
import { requireAppContext } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { deliverPendingEmails } from "@/lib/email-outbox";
import { getProvider } from "./providers";
import type { PaymentInstructions } from "./providers/types";
import { BILLING_ERRORS, RECEIPTS_BUCKET, type Quote } from "./types";

// Owner-only billing actions. The database decides everything (quotes, duplicates, limits); these
// re-check the session, validate input, call the RPC, and map its hint to billing.errors.*.

const planInput = z.object({ plan: z.string().regex(/^[a-z0-9_]{2,32}$/), interval: z.enum(["month", "year"]) });

function billingFail(error: PostgrestError | null): { ok: false; error: string; fieldErrors?: Record<string, ActionFieldError> } {
  if (error?.code === "42501") return { ok: false, error: "forbidden" };
  const hint = error?.hint ?? "";
  if (hint === "downgrade_over_limits") {
    // detail = {"max_stores": {"used": 2, "max": 1}, …}
    let over: Record<string, { used: number; max: number }> = {};
    try {
      over = JSON.parse(error?.details ?? "{}");
    } catch {}
    const fieldErrors = Object.fromEntries(
      Object.entries(over).map(([k, v]) => [k, { key: "overLimit", values: { used: String(v.used), max: String(v.max) } }]),
    );
    return { ok: false, error: hint, fieldErrors };
  }
  if ((BILLING_ERRORS as readonly string[]).includes(hint)) return { ok: false, error: hint };
  return { ok: false, error: "unexpectedError" };
}

async function requireOwner() {
  const ctx = await requireAppContext();
  return ctx.role === "owner" && !ctx.isDevice ? ctx : null;
}

export async function quotePlan(input: z.input<typeof planInput>): Promise<ActionResult<Quote>> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  const parsed = planInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "plan_unavailable" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("quote_plan_change", {
    p_org_id: ctx.org.id,
    p_plan_code: parsed.data.plan,
    p_interval: parsed.data.interval,
  });
  if (error) return billingFail(error);
  return ok(data as unknown as Quote);
}

const startInput = planInput.extend({ clientUuid: z.uuid(), provider: z.enum(["manual", "mock"]) });

/** Starts a payment at the quoted amount; a gateway provider gets its charge created here. */
export async function startPayment(input: z.input<typeof startInput>): Promise<ActionResult<{ paymentId: string }>> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  const parsed = startInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "plan_unavailable" };
  const provider = getProvider(parsed.data.provider);
  if (!provider) return { ok: false, error: "provider_unavailable" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("start_payment", {
    p_org_id: ctx.org.id,
    p_plan_code: parsed.data.plan,
    p_interval: parsed.data.interval,
    p_client_uuid: parsed.data.clientUuid,
    p_provider: provider.id,
  });
  if (error) return billingFail(error);
  const payment = data as { id: string; total: number; org_id: string; provider_ref: string | null };
  if (provider.id !== "manual" && !payment.provider_ref) {
    const charge = await provider.createCharge({
      paymentId: payment.id,
      orgId: payment.org_id,
      total: payment.total,
      currency: "EGP",
      description: `${parsed.data.plan} (${parsed.data.interval})`,
      instructions: {} as PaymentInstructions,
    });
    if (charge.kind === "pending") {
      await createAdminClient().rpc("billing_set_provider_ref", { p_payment_id: payment.id, p_provider_ref: charge.providerRef });
    }
  }
  revalidatePath("/billing");
  return ok({ paymentId: payment.id });
}

const receiptInput = z.object({
  paymentId: z.uuid(),
  method: z.enum(["instapay", "wallet", "bank"]),
  reference: z.string().trim().min(4).max(100),
  path: z.string().max(300),
});

/**
 * The receipt was uploaded by the browser (storage policy: the org's own open payment). The server
 * reads it back with the owner's session and hashes the stored bytes itself: a hash sent by the
 * browser is never trusted, so the same file can't be passed off as a new receipt.
 */
export async function submitReceipt(input: z.input<typeof receiptInput>): Promise<ActionResult> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  const parsed = receiptInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "bad_reference" };
  const { paymentId, method, reference, path } = parsed.data;
  if (!path.startsWith(`${ctx.org.id}/${paymentId}/`)) return { ok: false, error: "receipt_missing" };
  const supabase = await createClient();
  const { data: file, error: readError } = await supabase.storage.from(RECEIPTS_BUCKET).download(path);
  if (readError || !file) return { ok: false, error: "receipt_missing" };
  const sha256 = createHash("sha256").update(Buffer.from(await file.arrayBuffer())).digest("hex");
  // Service role: the RPC trusts this hash, so only the server may call it (owner checked there too).
  const { error } = await createAdminClient().rpc("submit_payment_receipt", {
    p_user_id: ctx.user.id,
    p_payment_id: paymentId,
    p_method: method,
    p_reference: reference,
    p_receipt_path: path,
    p_sha256: sha256,
  });
  if (error) return billingFail(error);
  await deliverPendingEmails().catch((e) => console.error("billing emails", e instanceof Error ? e.message : e));
  revalidatePath("/billing");
  return ok();
}

export async function cancelPayment(paymentId: string): Promise<ActionResult> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  if (!z.uuid().safeParse(paymentId).success) return { ok: false, error: "not_pending" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("cancel_payment", { p_payment_id: paymentId });
  if (error) return billingFail(error);
  revalidatePath("/billing");
  return ok();
}

/** A cheaper plan (or monthly instead of yearly) from the end of the paid period. */
export async function scheduleDowngrade(input: z.input<typeof planInput>): Promise<ActionResult> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  const parsed = planInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "plan_unavailable" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("schedule_downgrade", {
    p_org_id: ctx.org.id,
    p_plan_code: parsed.data.plan,
    p_interval: parsed.data.interval,
  });
  if (error) return billingFail(error);
  revalidatePath("/billing");
  return ok();
}

export async function cancelScheduledChange(): Promise<ActionResult> {
  const ctx = await requireOwner();
  if (!ctx) return { ok: false, error: "forbidden" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("cancel_scheduled_change", { p_org_id: ctx.org.id });
  if (error) return billingFail(error);
  revalidatePath("/billing");
  return ok();
}
