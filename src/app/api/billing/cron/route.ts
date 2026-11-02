import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { deliverPendingEmails } from "@/lib/email-outbox";

// Hourly from the host's scheduler (e.g. Vercel Cron) with "Authorization: Bearer $CRON_SECRET".
// Statuses are computed from dates on every read, so a missed run never blocks or frees anyone: the
// tick only records status changes, applies downgrades due at period end and queues/sends emails.
function authorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  const given = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  if (secret.length < 16 || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function run(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ ok: false }, { status: 401 });
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("billing_tick", {});
  if (error) {
    console.error("billing tick", error.message);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
  let sent = 0;
  // Drain what the tick (and earlier failures) queued, a page at a time.
  for (let i = 0; i < 10; i++) {
    const n = await deliverPendingEmails(50);
    sent += n;
    if (n === 0) break;
  }
  return NextResponse.json({ ok: true, tick: data, sent });
}

export const GET = run;
export const POST = run;
