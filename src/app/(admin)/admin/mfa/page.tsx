import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { MfaForm } from "@/features/admin/components/mfa-form";
import { requirePlatformAdmin } from "@/lib/auth";
import { redirect } from "next/navigation";

// Platform admins enroll or verify a TOTP factor here; the panel needs the resulting aal2 session.
export default async function AdminMfaPage() {
  const admin = await requirePlatformAdmin();
  if (admin.aal2) redirect("/admin");
  const t = await getTranslations("admin.mfa");
  return (
    <CenteredCard title={t("title")}>
      <MfaForm />
    </CenteredCard>
  );
}
