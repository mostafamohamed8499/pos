import { getTranslations } from "next-intl/server";
import { PosSettingsForm } from "@/features/pos/components/pos-settings-form";
import { requireEditor } from "@/lib/auth";
import { DEFAULT_SCALE_FORMAT, isValidScaleFormat } from "@/lib/scale-barcode";
import { createClient } from "@/lib/supabase/server";

export default async function PosSettingsPage() {
  const ctx = await requireEditor();
  const t = await getTranslations("posSettings");
  const supabase = await createClient();
  const [orgRes, storeRes, pinRes] = await Promise.all([
    supabase.from("organizations").select("max_cashier_discount_bp").eq("id", ctx.org.id).single(),
    ctx.store
      ? supabase.from("stores").select("scale_barcode").eq("id", ctx.store.id).single()
      : Promise.resolve({ data: null, error: null }),
    supabase.from("member_pins").select("member_id").eq("org_id", ctx.org.id).maybeSingle(),
  ]);
  if (orgRes.error) throw orgRes.error;
  const scale = storeRes.data?.scale_barcode;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t("title")}</h1>
      <PosSettingsForm
        isOwner={ctx.role === "owner"}
        maxDiscountBp={orgRes.data.max_cashier_discount_bp}
        storeName={ctx.store?.name ?? null}
        scaleFormat={isValidScaleFormat(scale) ? scale : DEFAULT_SCALE_FORMAT}
        hasPin={!!pinRes.data}
      />
    </div>
  );
}
