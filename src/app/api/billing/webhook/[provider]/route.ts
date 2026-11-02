import { NextResponse, type NextRequest } from "next/server";
import { getProvider } from "@/features/billing/providers";
import { createAdminClient } from "@/lib/supabase/admin";
import { deliverPendingEmails } from "@/lib/email-outbox";

// Provider webhooks. The provider checks the request is genuine; the database applies the event once
// (billing_provider_event: idempotent on the event id, refuses an amount that isn't the payment's total).
export async function POST(request: NextRequest, ctx: RouteContext<"/api/billing/webhook/[provider]">) {
  const { provider: id } = await ctx.params;
  const provider = getProvider(id);
  if (!provider) return NextResponse.json({ ok: false, reason: "unknown_provider" }, { status: 404 });

  const event = await provider.verifyWebhook(request);
  if (!event) return NextResponse.json({ ok: false, reason: "bad_signature" }, { status: 401 });

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("billing_provider_event", {
    p_provider: provider.id,
    p_event_id: event.eventId,
    p_payment_id: event.paymentId,
    p_type: event.type,
    p_amount: event.amount,
    p_provider_ref: event.providerRef,
  });
  if (error) {
    console.error("billing webhook", error.message);
    return NextResponse.json({ ok: false, reason: "error" }, { status: 500 });
  }
  const result = data as { ok: boolean; reason?: string; replayed?: boolean };
  await deliverPendingEmails().catch((e) => console.error("billing emails", e instanceof Error ? e.message : e));
  // A refusal is final for this event: 409 tells the provider not to retry it.
  return NextResponse.json(result, { status: result.ok ? 200 : 409 });
}
