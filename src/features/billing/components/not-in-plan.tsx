import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { Button } from "@/components/ui/button";

/** A page whose feature the org's plan doesn't include (plans.features). */
export async function NotInPlan({ isOwner }: { isOwner: boolean }) {
  const t = await getTranslations("billing");
  return (
    <div className="mx-auto mt-8 flex max-w-lg flex-col items-center gap-3 rounded-xl border p-6 text-center">
      <p>{t("notInPlan")}</p>
      {isOwner && (
        <Button asChild variant="outline">
          <Link href="/billing">{t("seePlans")}</Link>
        </Button>
      )}
    </div>
  );
}
