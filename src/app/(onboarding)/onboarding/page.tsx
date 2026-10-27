import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { OnboardingForm } from "@/features/onboarding/components/onboarding-form";
import { getMemberships, getSessionUser } from "@/lib/auth";

export default async function OnboardingPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if ((await getMemberships(user.id)).length > 0) redirect("/");

  const t = await getTranslations("onboarding");

  return (
    <CenteredCard title={t("title")} description={t("description")}>
      <OnboardingForm />
    </CenteredCard>
  );
}
