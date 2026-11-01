import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { Button } from "@/components/ui/button";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { AcceptInvitation } from "@/features/staff/components/accept-invitation";
import { getSessionUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type Invitation = { status: string; org_name?: string; role?: "owner" | "manager"; email?: string; email_matches?: boolean };

// An invitation link. Signed out: sign in or sign up first (and come back). Signed in: accept,
// if the account's email is the invited one (get_invitation / accept_invitation check it).
export default async function InvitePage({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const t = await getTranslations("invite");
  const tRoles = await getTranslations("roles");
  const back = `/invite/${encodeURIComponent(token)}`;
  const user = await getSessionUser();

  if (!user) {
    return (
      <CenteredCard title={t("title")} description={t("signInFirst")}>
        <div className="flex flex-col gap-2">
          <Button asChild>
            <Link href={`/login?next=${encodeURIComponent(back)}`}>{t("signIn")}</Link>
          </Button>
          <Button asChild variant="outline">
            <Link href={`/signup?next=${encodeURIComponent(back)}`}>{t("signUp")}</Link>
          </Button>
        </div>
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
