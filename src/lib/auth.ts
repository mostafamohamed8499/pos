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

export type BillingSummary = {
  status: SubscriptionStatus;
  inTrial: boolean;
  /** Paid (or trial, or comp) until. */
  through: string | null;
  trialEndsAt: string | null;
  /** When new sales stop if nobody pays (grace end, or the admin restriction). */
  restrictAt: string | null;
  adminRestricted: boolean;
  features: Record<string, boolean>;
};

/** Paused: the owner is sent to /billing, other members see a notice, tills stop new sales. */
export function isRestricted(s: BillingSummary | null): boolean {
  return s?.status === "restricted" || s?.status === "canceled";
}

/** A plan feature flag; no subscription row (platform/test data) = everything on. */
export function hasFeature(s: BillingSummary | null, key: "reports_export" | "loss_prevention"): boolean {
  return s?.features[key] ?? true;
}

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
  /** Effective billing state (public.billing_status: computed from dates, never a stale column). */
  subscription: BillingSummary | null;
  /** The member's PIN predates the 6-digit rule (pin_length null) or someone else set it: /change-pin first. */
  pinChangeRequired: boolean;
  /** A paired till's own session: it only runs the sell screen, never the back office. */
  isDevice: boolean;
};

function billingSummary(raw: unknown): BillingSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  return {
    status: b.status as SubscriptionStatus,
    inTrial: b.in_trial === true,
    through: (b.through as string | null) ?? null,
    trialEndsAt: (b.trial_ends_at as string | null) ?? null,
    restrictAt: (b.restrict_at as string | null) ?? null,
    adminRestricted: b.admin_restricted === true,
    features: (b.features as Record<string, boolean> | null) ?? {},
  };
}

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
    // A platform admin with no shop of their own works in the admin panel.
    const { data: platformAdmin } = await supabase.rpc("is_platform_admin");
    if (platformAdmin) redirect("/admin");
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
    supabase.rpc("billing_status", { p_org_id: membership.org.id }),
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
    subscription: billingSummary(subscriptionRes.data),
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

/** Platform admin who hasn't passed MFA yet (the /admin/mfa page). Others go home. */
export const requirePlatformAdmin = cache(async (): Promise<{ id: string; email: string | null; aal2: boolean }> => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims) redirect("/login");
  const { data: isAdmin } = await supabase.rpc("is_platform_admin");
  if (!isAdmin) redirect("/");
  return { id: data.claims.sub, email: (data.claims.email as string | undefined) ?? null, aal2: data.claims.aal === "aal2" };
});

/**
 * The super admin panel: a platform admin with an MFA (aal2) session. The database refuses every
 * super-admin read and write without aal2 too; this only decides what to render. Pages call it as
 * well as the layout: they render in parallel, so a page must not query before the check.
 */
export async function requireSuperAdmin() {
  const admin = await requirePlatformAdmin();
  if (!admin.aal2) redirect("/admin/mfa");
  return admin;
}

/** For Server Actions: the super admin with an MFA session, or null (no redirect). */
export async function superAdminOrNull(): Promise<{ id: string } | null> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims || data.claims.aal !== "aal2") return null;
  const { data: isAdmin } = await supabase.rpc("is_platform_admin");
  return isAdmin ? { id: data.claims.sub } : null;
}
