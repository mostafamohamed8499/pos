import { getTranslations } from "next-intl/server";
import { StaffManager, type InvitationRow, type StaffRow } from "@/features/staff/components/staff-manager";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

// Owners and managers: staff of their branches (staff_list), and the owner's pending invitations.
export default async function StaffPage() {
  const ctx = await requireEditor();
  const t = await getTranslations("staff");
  const supabase = await createClient();
  const isOwner = ctx.role === "owner";
  const [staffRes, invitationsRes] = await Promise.all([
    supabase.rpc("staff_list", { p_org_id: ctx.org.id }),
    isOwner
      ? supabase
          .from("invitations")
          .select("id, email, role, expires_at, invitation_stores(store_id)")
          .eq("org_id", ctx.org.id)
          .eq("status", "pending")
          .order("created_at", { ascending: false })
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (staffRes.error) throw staffRes.error;
  if (invitationsRes.error) throw invitationsRes.error;
  const invitations: InvitationRow[] = (invitationsRes.data ?? []).map((i) => ({
    id: i.id,
    email: i.email,
    role: i.role as InvitationRow["role"],
    expires_at: i.expires_at,
    store_ids: i.invitation_stores.map((s) => s.store_id),
  }));

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      <StaffManager
        members={staffRes.data as StaffRow[]}
        invitations={invitations}
        stores={ctx.stores}
        isOwner={isOwner}
        selfUserId={ctx.user.id}
        orgName={ctx.org.name}
      />
    </div>
  );
}
