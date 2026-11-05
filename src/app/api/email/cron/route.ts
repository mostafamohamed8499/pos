import { NextResponse, type NextRequest } from "next/server";
import { cronAuthorized } from "@/lib/cron-auth";
import { deliverPendingEmails } from "@/lib/email-outbox";

// Email retry job: every 10 minutes from the host's scheduler (vercel.json) with "Authorization: Bearer
// $CRON_SECRET". Sends what is due in private.email_outbox; failures wait with backoff (claim_pending_emails).
async function run(request: NextRequest) {
  if (!cronAuthorized(request.headers.get("authorization"))) return NextResponse.json({ ok: false }, { status: 401 });
  let sent = 0;
  for (let i = 0; i < 10; i++) {
    const n = await deliverPendingEmails(50);
    sent += n;
    if (n === 0) break;
  }
  return NextResponse.json({ ok: true, sent });
}

export const GET = run;
export const POST = run;
