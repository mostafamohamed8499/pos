import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { Button } from "@/components/ui/button";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { AcceptInvitation } from "@/features/staff/components/accept-invitation";
import { CreateAccountForm, EmailMeLink } from "@/features/staff/components/invite-forms";
import { lookupInvitation } from "@/features/staff/invitations";
import { getSessionUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type Invitation = { status: string; org_name?: string; role?: "owner" | "manager"; email?: string; email_matches?: boolean };

// An invitation link. Signed out: a new address creates its account here, only from the emailed link
// (?v=, the email-only secret); an existing account signs in by email link. Signed in: accept, if the
// account's email is the invited one (get_invitation / accept_invitation check it).
export default async function InvitePage({ params, searchParams }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const { v } = await searchParams;
  const verify = typeof v === "string" ? v : null;
  const t = await getTranslations("invite");
  const tRoles = await getTranslations("roles");
  const back = `/invite/${encodeURIComponent(token)}`;
  const user = await getSessionUser();

  if (!user) {
    // Signed out: no account exists for a new address until they accept from the emailed link.
    const inv = await lookupInvitation(token, verify);
    if (inv.status !== "pending" || !inv.email) {
      return (
        <CenteredCard title={t("title")}>
          <p className="text-sm">{t(`status.${inv.status === "pending" ? "invalid" : inv.status}`)}</p>
        </CenteredCard>
      );
    }
    const summary = t("summary", { org: inv.org_name ?? "", role: tRoles(inv.role ?? "manager") });
    if (inv.has_account) {
      return (
        <CenteredCard title={t("title")} description={summary}>
          <div className="flex flex-col gap-3 text-sm">
            <p>{t("existingAccount", { email: inv.email })}</p>
            <EmailMeLink token={token} label={t("emailMe")} />
            <Button asChild variant="outline">
              <Link href={`/login?next=${encodeURIComponent(back)}`}>{t("signIn")}</Link>
            </Button>
          </div>
        </CenteredCard>
      );
    }
    if (!inv.verified) {
      return (
        <CenteredCard title={t("title")} description={summary}>
          <div className="flex flex-col gap-3 text-sm">
            <p>{t("openFromEmail", { email: inv.email })}</p>
            <EmailMeLink token={token} label={t("emailMeInvitation")} />
          </div>
        </CenteredCard>
      );
    }
    return (
      <CenteredCard title={t("title")} description={summary}>
        <CreateAccountForm token={token} verify={verify!} email={inv.email} />
      </CenteredCard>
    );
  }

  const supabase = await createClient();
  const { data } = await supabase.rpc("get_invitation", { p_token: token });
  const inv = (data ?? { status: "invalid" }) as Invitation;
  if (inv.status !== "pending") {
    return (
      <CenteredCard title={t("title")}>
        <p className="text-sm">{t(`status.${inv.status === "accepted" || inv.status === "expired" || inv.status === "revoked" ? inv.status : "invalid"}`)}</p>
      </CenteredCard>
    );
  }
  if (!inv.email_matches) {
    return (
      <CenteredCard title={t("title")}>
        <div className="flex flex-col gap-3 text-sm">
          <p>{t("wrongAccount", { invited: inv.email ?? "", current: user.email ?? "" })}</p>
          <p className="text-muted-foreground">{t("switchAccount")}</p>
          <SignOutButton />
        </div>
      </CenteredCard>
    );
  }
  return (
    <CenteredCard title={t("title")} description={t("summary", { org: inv.org_name ?? "", role: tRoles(inv.role ?? "manager") })}>
      <AcceptInvitation token={token} />
    </CenteredCard>
  );
}
