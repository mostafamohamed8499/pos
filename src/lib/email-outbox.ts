import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email";
import { ownerNoticeEmail } from "@/features/staff/emails";
import { billingEmail, isBillingEmailKind, type BillingEmailData } from "@/features/billing/emails";

const siteUrl = () => process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/**
 * Sends what the database queued (private.email_outbox, written in the same transaction as the change
 * it reports). An email that fails stays queued and is retried with backoff (8 tries): by /api/email/cron
 * every 10 minutes, the hourly /api/billing/cron, or the next owner change or billing action. A database
 * error is thrown, so the cron answers 500 and the error is reported instead of reading as "nothing to send".
 */
export async function deliverPendingEmails(limit = 20): Promise<number> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("claim_pending_emails", { p_limit: limit });
  if (error) throw new Error(`claim_pending_emails: ${error.code ?? ""} ${error.message}`);
  let sent = 0;
  for (const e of data ?? []) {
    const email = isBillingEmailKind(e.kind)
      ? billingEmail({ to: e.to_email, orgName: e.org_name, kind: e.kind, data: e.data as BillingEmailData, siteUrl: siteUrl() })
      : (() => {
          const d = e.data as { actor_name?: string | null; owner_name?: string | null; new_role?: "manager" | "cashier" | null; at?: string };
          return ownerNoticeEmail({
            to: e.to_email,
            orgName: e.org_name,
            kind: e.kind as "owner_demoted" | "owner_deactivated" | "owner_added",
            actorName: d.actor_name ?? null,
            ownerName: d.owner_name ?? null,
            newRole: d.new_role ?? null,
            at: d.at ?? new Date().toISOString(),
          });
        })();
    const ok = await sendEmail(email);
    if (ok) sent++;
    const marked = await admin.rpc("mark_email_sent", { p_id: e.id, p_error: ok ? undefined : "smtp" });
    // Not marked: the row would go out again after its lease. Stop and report rather than keep sending.
    if (marked.error) throw new Error(`mark_email_sent: ${marked.error.code ?? ""} ${marked.error.message}`);
  }
  return sent;
}
