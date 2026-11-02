import { SettingsEditor, type PlatformSettings } from "@/features/admin/components/settings-editor";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// Payment instructions owners see, VAT rate, grace, and the seller printed on invoices.
export default async function AdminSettingsPage() {
  await requireSuperAdmin();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("platform_settings")
    .select("payment_instructions, vat_rate_bp, grace_days, cancel_after_days, seller")
    .single();
  if (error) throw error;
  return <SettingsEditor settings={data as unknown as PlatformSettings} />;
}
