import "server-only";
import { intlLocale } from "@/i18n/config";
import type { AppContext } from "@/lib/auth";
import type { RolePermissions } from "@/lib/permissions";
import { createClient } from "@/lib/supabase/server";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "YYYY-MM-DD" in the URL → today in Cairo by default; the range covers whole days in the org's time zone. */
/** "YYYY-MM-DD" of a moment in Cairo (Western digits whatever the UI language). */
function cairoDay(at: Date): string {
  const parts = new Intl.DateTimeFormat(intlLocale("en"), { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function dateRange(params: Record<string, string | string[] | undefined>, defaultDays = 7) {
  const today = cairoDay(new Date());
  const start = cairoDay(new Date(Date.now() - (defaultDays - 1) * 86_400_000));
  const from = typeof params.from === "string" && DAY.test(params.from) ? params.from : start;
  const to = typeof params.to === "string" && DAY.test(params.to) ? params.to : today;
  // Postgres reads "<day> <time> <zone>" as a timestamptz in that zone.
  return { from, to, fromTs: `${from} 00:00:00 Africa/Cairo`, toTs: `${to} 23:59:59.999 Africa/Cairo` };
}

/** Member id → display name, for the org (profiles are readable for members of the same org). */
export async function memberNames(ctx: AppContext): Promise<Map<string, { name: string | null; role: string; userId: string }>> {
  const supabase = await createClient();
  const { data: members, error } = await supabase.from("org_members").select("id, user_id, role").eq("org_id", ctx.org.id);
  if (error) throw error;
  const { data: profiles } = await supabase.from("profiles").select("id, full_name").in("id", members.map((m) => m.user_id));
  const names = new Map((profiles ?? []).map((p) => [p.id, p.full_name?.trim() || null]));
  return new Map(members.map((m) => [m.id, { name: names.get(m.user_id) ?? null, role: m.role, userId: m.user_id }]));
}

export async function permissionMatrix(ctx: AppContext) {
  const supabase = await createClient();
  const [rows, org] = await Promise.all([
    supabase.from("role_permissions").select("*").eq("org_id", ctx.org.id),
    supabase.from("organizations").select("shift_variance_threshold, return_window_days").eq("id", ctx.org.id).single(),
  ]);
  if (rows.error) throw rows.error;
  if (org.error) throw org.error;
  return { matrix: rows.data as unknown as RolePermissions[], settings: org.data };
}

export type ShiftListItem = {
  id: string;
  zNumber: string | null;
  registerName: string;
  cashierName: string | null;
  openedAt: string;
  closedAt: string | null;
  status: "open" | "closed";
  counted: number | null;
  expected: number | null;
  variance: number | null;
  varianceStatus: string | null;
};

/** Shifts of the active branch in the range, newest first (RLS: the branches the user works in). */
export async function shiftList(ctx: AppContext, range: { fromTs: string; toTs: string }, status: string | null): Promise<ShiftListItem[]> {
  if (!ctx.store) return [];
  const supabase = await createClient();
  let q = supabase
    .from("shifts")
    .select("id, z_number, opened_at, closed_at, status, counted_cash, expected_cash, cash_difference, variance_status, cashier_member_id, register:registers(name)")
    .eq("store_id", ctx.store.id)
    .gte("opened_at", range.fromTs)
    .lte("opened_at", range.toTs)
    .order("opened_at", { ascending: false })
    .limit(200);
  if (status === "open" || status === "closed") q = q.eq("status", status);
  if (status === "pending") q = q.eq("variance_status", "pending");
  const [{ data, error }, names] = await Promise.all([q, memberNames(ctx)]);
  if (error) throw error;
  return data.map((s) => ({
    id: s.id,
    zNumber: s.z_number,
    registerName: s.register?.name ?? "—",
    cashierName: s.cashier_member_id ? (names.get(s.cashier_member_id)?.name ?? null) : null,
    openedAt: s.opened_at,
    closedAt: s.closed_at,
    status: s.status,
    counted: s.counted_cash,
    expected: s.expected_cash,
    variance: s.cash_difference,
    varianceStatus: s.variance_status,
  }));
}
