import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/types/database";

// Data Access Layer: the only place pages read "who is the user and where are they working".
// Authorization itself is enforced by RLS; these helpers decide what to render/redirect.

export const ACTIVE_ORG_COOKIE = "active_org";
export const ACTIVE_STORE_COOKIE = "active_store";

type OrgRole = Database["public"]["Enums"]["org_role"];
type SubscriptionStatus = Database["public"]["Enums"]["subscription_status"];

export type StoreSummary = { id: string; name: string; code: string };

export type AppContext = {
  user: { id: string; email: string | null; fullName: string | null };
  org: { id: string; name: string };
  role: OrgRole;
  /** Owners and managers edit catalog/stock; cashiers are read-only (RLS enforces it too). */
  canEdit: boolean;
  /** Branches this user can access (RLS-filtered). */
  stores: StoreSummary[];
  /** Active branch from the active_store cookie, falling back to the first one. */
  store: StoreSummary | null;
  subscription: { status: SubscriptionStatus; trialEndsAt: string | null } | null;
  /** The member's PIN predates the 6-digit rule (pin_length null) or someone else set it: /change-pin first. */
  pinChangeRequired: boolean;
  /** A paired till's own session: it only runs the sell screen, never the back office. */
  isDevice: boolean;
};

/** Like requireAppContext, but sends cashiers away from edit-only pages. */
export async function requireEditor(): Promise<AppContext> {
  const ctx = await requireAppContext();
  if (!ctx.canEdit) redirect("/");
  return ctx;
}

/** Returns the signed-in user's id + email, or null. */
export const getSessionUser = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims) return null;
  return { id: data.claims.sub, email: (data.claims.email as string | undefined) ?? null };
});

/** Active org memberships of the current user (RLS limits this to their own rows' orgs). */
export const getMemberships = cache(async (userId: string) => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("org_members")
    .select("role, kind, org:organizations!org_members_org_id_fkey!inner(id, name)")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("created_at");
  if (error) throw error;
  return data;
});

/**
 * Full context for app pages. Redirects to /login when signed out and to
 * /onboarding when the user has no organization yet.
 */
export const requireAppContext = cache(async (): Promise<AppContext> => {
  const sessionUser = await getSessionUser();
  if (!sessionUser) redirect("/login");

  const memberships = await getMemberships(sessionUser.id);
  if (memberships.length === 0) {
    // Removed from their organization: no back office, no new organization. Sign out and say so.
    const supabase = await createClient();
    const { data: removed } = await supabase.rpc("my_access_removed");
    if (removed) redirect("/auth/signout?reason=deactivated");
    redirect("/onboarding");
  }

  const cookieStore = await cookies();
  const preferredOrgId = cookieStore.get(ACTIVE_ORG_COOKIE)?.value;
  const membership = memberships.find((m) => m.org.id === preferredOrgId) ?? memberships[0];

  const supabase = await createClient();
  const [profileRes, storesRes, subscriptionRes, pinRes] = await Promise.all([
    supabase.from("profiles").select("full_name").eq("id", sessionUser.id).maybeSingle(),
    supabase
      .from("stores")
      .select("id, name, code")
      .eq("org_id", membership.org.id)
      .eq("is_active", true)
      .order("created_at"),
    supabase
      .from("subscriptions")
      .select("status, trial_ends_at")
      .eq("org_id", membership.org.id)
      .maybeSingle(),
    // RLS: only the member's own PIN row is visible.
    supabase.from("member_pins").select("pin_length, must_change").eq("org_id", membership.org.id).maybeSingle(),
  ]);
  if (storesRes.error) throw storesRes.error;

  const preferredStoreId = cookieStore.get(ACTIVE_STORE_COOKIE)?.value;
  const stores = storesRes.data;
  const store = stores.find((s) => s.id === preferredStoreId) ?? stores[0] ?? null;

  return {
    user: { ...sessionUser, fullName: profileRes.data?.full_name ?? null },
    org: membership.org,
    role: membership.role,
    canEdit: membership.role === "owner" || membership.role === "manager",
    stores,
    store,
    subscription: subscriptionRes.data
      ? { status: subscriptionRes.data.status, trialEndsAt: subscriptionRes.data.trial_ends_at }
      : null,
    pinChangeRequired: !!pinRes.data && (pinRes.data.pin_length !== 6 || pinRes.data.must_change),
    isDevice: membership.kind === "device",
  };
});

/** For the guarded app and the till: a member with an old (pre-6-digit) PIN changes it first. */
export async function requireAppContextWithPin(): Promise<AppContext> {
  const ctx = await requireAppContext();
  if (ctx.pinChangeRequired) redirect("/change-pin");
  return ctx;
}

/** The back office: people only. A paired till's session goes back to its sell screen. */
export async function requireBackOffice(): Promise<AppContext> {
  const ctx = await requireAppContextWithPin();
  if (ctx.isDevice) redirect("/sell");
  return ctx;
}
