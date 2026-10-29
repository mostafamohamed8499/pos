import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { ChangePinForm } from "@/features/pos/components/change-pin-form";
import { requireAppContext } from "@/lib/auth";

// Members whose PIN predates the 6-digit rule land here after signing in (see requireAppContextWithPin).
export default async function ChangePinPage() {
  const ctx = await requireAppContext();
  if (!ctx.pinChangeRequired) redirect("/");
  const t = await getTranslations("changePin");
  return (
    <CenteredCard title={t("title")} description={t("description")}>
      <ChangePinForm />
      <div className="mt-2 flex justify-center">
        <SignOutButton />
      </div>
    </CenteredCard>
  );
}
