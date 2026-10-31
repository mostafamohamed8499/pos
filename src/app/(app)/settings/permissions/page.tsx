import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PermissionsForm } from "@/features/controls/components/permissions-form";
import { permissionMatrix } from "@/features/controls/queries";
import { requireAppContext } from "@/lib/auth";

// Owner only: the permission matrix. The database enforces it on every till and RPC.
export default async function PermissionsPage() {
  const ctx = await requireAppContext();
  if (ctx.role !== "owner") redirect("/");
  const t = await getTranslations("permissions");
  const { matrix, settings } = await permissionMatrix(ctx);
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      <PermissionsForm matrix={matrix} settings={settings} />
    </div>
  );
}
