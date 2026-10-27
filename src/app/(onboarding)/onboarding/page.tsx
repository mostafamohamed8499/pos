import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { LogOutIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CenteredCard } from "@/components/layout/centered-card";
import { signOut } from "@/features/auth/actions";
import { OnboardingForm } from "@/features/onboarding/components/onboarding-form";
import { getMemberships, getSessionUser } from "@/lib/auth";

export default async function OnboardingPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if ((await getMemberships(user.id)).length > 0) redirect("/");

  const t = await getTranslations("onboarding");
  const tCommon = await getTranslations("common");

  return (
    <CenteredCard
      title={t("title")}
      description={t("description")}
      headerActions={
        <form action={signOut}>
          <Button type="submit" variant="ghost" size="sm">
            <LogOutIcon className="rtl:-scale-x-100" />
            {tCommon("signOut")}
          </Button>
        </form>
      }
    >
      <OnboardingForm />
    </CenteredCard>
  );
}
