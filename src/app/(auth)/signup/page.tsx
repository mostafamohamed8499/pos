import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { SignupForm } from "@/features/auth/components/auth-forms";

export default async function SignupPage() {
  const t = await getTranslations("auth");

  return (
    <CenteredCard title={t("signupTitle")} description={t("signupDescription")}>
      <SignupForm />
    </CenteredCard>
  );
}
