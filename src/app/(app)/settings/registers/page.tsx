import { getTranslations } from "next-intl/server";
import { PrinterSettingsCard } from "@/features/pos/components/printer-settings-card";
import { PairingPanel, type CodeRow, type DeviceRow } from "@/features/staff/components/pairing-panel";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// Owners and managers: pair a till with the active branch (code / QR), and see or unpair its devices.
export default async function RegistersPage() {
  const ctx = await requireEditor();
  const t = await getTranslations("registers");
  if (!ctx.store) return <p className="text-muted-foreground">{t("noBranch")}</p>;
  const supabase = await createClient();
  const [registersRes, devicesRes, codesRes] = await Promise.all([
    supabase.from("registers").select("id, name, print_settings").eq("store_id", ctx.store.id).eq("is_active", true).order("code"),
    supabase.rpc("store_devices", { p_store_id: ctx.store.id }),
    supabase
      .from("pairing_codes")
      .select("id, register_name, register_id, expires_at")
      .eq("store_id", ctx.store.id)
      .is("used_at", null)
      .is("revoked_at", null)
      .gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false }),
  ]);
  if (registersRes.error) throw registersRes.error;
  if (devicesRes.error) throw devicesRes.error;
  if (codesRes.error) throw codesRes.error;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title", { store: ctx.store.name })}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      <PairingPanel
        storeId={ctx.store.id}
        registers={registersRes.data}
        devices={devicesRes.data as DeviceRow[]}
        codes={codesRes.data as CodeRow[]}
      />
      <PrinterSettingsCard registers={registersRes.data} />
    </div>
  );
}
