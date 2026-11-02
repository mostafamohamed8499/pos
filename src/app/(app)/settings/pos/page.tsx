import { getTranslations } from "next-intl/server";
import { PosSettingsForm } from "@/features/pos/components/pos-settings-form";
import { requireAppContext } from "@/lib/auth";
import { DEFAULT_SCALE_FORMAT, isValidScaleFormat } from "@/lib/scale-barcode";
import { createClient } from "@/lib/supabase/server";

export default async function PosSettingsPage() {
  const ctx = await requireAppContext();
  const t = await getTranslations("posSettings");
  const supabase = await createClient();
  const [orgRes, storeRes, keyRes] = await Promise.all([
    // The cashier discount limit is the cashier row of the permission matrix (/settings/permissions).
    supabase.from("role_permissions").select("max_discount_bp").eq("org_id", ctx.org.id).eq("role", "cashier").single(),
    ctx.store && ctx.canEdit
      ? supabase.from("stores").select("scale_barcode, day_cutoff_hour").eq("id", ctx.store.id).single()
      : Promise.resolve({ data: null, error: null }),
    supabase.rpc("my_offline_key_status", { p_org_id: ctx.org.id }),
  ]);
  if (orgRes.error) throw orgRes.error;
  const scale = storeRes.data?.scale_barcode;
  const key = (keyRes.data ?? {}) as { has_pin?: boolean; has_key?: boolean };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t("title")}</h1>
      <PosSettingsForm
        isOwner={ctx.role === "owner"}
        canEdit={ctx.canEdit}
        maxDiscountBp={orgRes.data.max_discount_bp}
        storeName={ctx.store?.name ?? null}
        scaleFormat={isValidScaleFormat(scale) ? scale : DEFAULT_SCALE_FORMAT}
        dayCutoffHour={storeRes.data?.day_cutoff_hour ?? null}
        hasPin={!!key.has_pin}
        hasOfflineKey={!!key.has_key}
      />
    </div>
  );
}
