import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { SignupForm } from "@/features/auth/components/auth-forms";

export default async function SignupPage({ searchParams }: PageProps<"/signup">) {
  const t = await getTranslations("auth");
  const { next } = await searchParams;

  return (
    <CenteredCard title={t("signupTitle")} description={t("signupDescription")}>
      <SignupForm next={typeof next === "string" ? next : undefined} />
    </CenteredCard>
  );
}
