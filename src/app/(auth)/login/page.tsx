import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { LoginForm } from "@/features/auth/components/auth-forms";
import { ForgetTillSecrets } from "@/features/auth/components/forget-till-secrets";

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const t = await getTranslations("auth");
  const { error, next } = await searchParams;

  return (
    <CenteredCard title={t("loginTitle")} description={t("loginDescription")}>
      <LoginForm
        initialError={error === "callback" ? "callbackError" : error === "deactivated" ? "deactivated" : undefined}
        next={typeof next === "string" ? next : undefined}
      />
      <ForgetTillSecrets />
    </CenteredCard>
  );
}
