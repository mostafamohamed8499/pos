import { PlanEditor, type EditablePlan } from "@/features/admin/components/plan-editor";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// Prices, limits and feature flags per plan (admin_save_plan, audited). Nothing is hard-coded.
export default async function AdminPlansPage() {
  await requireSuperAdmin();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("plans")
    .select("code, name_ar, name_en, price_monthly, price_yearly, trial_days, limits, features, is_active, sort_order")
    .order("sort_order");
  if (error) throw error;
  return (
    <div className="flex flex-col gap-3">
      {(data as unknown as EditablePlan[]).map((p) => <PlanEditor key={p.code} plan={p} />)}
      <PlanEditor plan={null} />
    </div>
  );
}
