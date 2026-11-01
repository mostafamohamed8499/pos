import { getTranslations } from "next-intl/server";
import { CenteredCard } from "@/components/layout/centered-card";
import { PairForm } from "@/features/staff/components/pair-form";

// Public: a new till pairs with a code (typed, or from the QR's link). No account needed here.
export default async function PairPage({ searchParams }: PageProps<"/pair">) {
  const t = await getTranslations("pair");
  const { code } = await searchParams;
  return (
    <CenteredCard title={t("title")} description={t("description")}>
      <PairForm initialCode={typeof code === "string" ? code.slice(0, 12) : ""} />
    </CenteredCard>
  );
}
