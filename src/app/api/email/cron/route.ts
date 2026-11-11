import { NextResponse, type NextRequest } from "next/server";
import { cronAuthorized } from "@/lib/cron-auth";
import { deliverPendingEmails } from "@/lib/email-outbox";

// Email retry job: every 10 minutes from the host's scheduler (vercel.json) with "Authorization: Bearer
// $CRON_SECRET". Sends what is due in private.email_outbox; failures wait with backoff (claim_pending_emails).
// A claim counts as a try, so a run killed mid-batch would burn tries of emails it never sent: small
// batches, and stop well before the time limit (the rest goes with the next run, 10 minutes later).
export const maxDuration = 60;
const BATCH = 20;
const BUDGET_MS = 40_000;

async function run(request: NextRequest) {
  if (!cronAuthorized(request.headers.get("authorization"))) return NextResponse.json({ ok: false }, { status: 401 });
  const started = Date.now();
  let sent = 0;
  while (Date.now() - started < BUDGET_MS) {
    const n = await deliverPendingEmails(BATCH);
    sent += n;
    if (n === 0) break;
  }
  return NextResponse.json({ ok: true, sent });
}

export const GET = run;
export const POST = run;
