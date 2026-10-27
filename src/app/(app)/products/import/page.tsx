import { getTranslations } from "next-intl/server";
import { ImportWizard } from "@/features/import-export/components/import-wizard";
import { requireEditor } from "@/lib/auth";

export default async function ImportPage() {
  const ctx = await requireEditor();
  if (!ctx.store) return <p className="text-muted-foreground">{(await getTranslations("inventory"))("noStore")}</p>;
  return <ImportWizard storeName={ctx.store.name} />;
}
