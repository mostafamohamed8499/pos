import "server-only";
import type { AppContext } from "@/lib/auth";
import { compareRange, reportRange, type Compare } from "@/lib/business-day";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Params = Record<string, string | string[] | undefined>;

export type ReportFilters = {
  orgId: string;
  from: string;
  to: string;
  today: string;
  store: string | null;
  register: string | null;
  member: string | null;
  compare: Compare;
  previous: { from: string; to: string } | null;
};

export type SalesSumsRow = {
  orders: number; total: number; subtotal: number; discount_total: number; order_discount: number;
  discounted_orders: number; approved_discounts: number; tax_total: number; lines: number; cost: number;
  cost_missing_lines: number; cost_missing_revenue: number; returns: number; refund_total: number;
  refund_tax: number; returned_cost: number;
};
export const ZERO_SUMS: SalesSumsRow = {
  orders: 0, total: 0, subtotal: 0, discount_total: 0, order_discount: 0, discounted_orders: 0, approved_discounts: 0,
  tax_total: 0, lines: 0, cost: 0, cost_missing_lines: 0, cost_missing_revenue: 0, returns: 0, refund_total: 0,
  refund_tax: 0, returned_cost: 0,
};

export type Completeness = {
  pending: Array<{ store_name: string; register_name: string; pending_count: number; oldest_pending_at: string | null }>;
  silent: Array<{ store_name: string; register_name: string; last_seen_at: string }>;
  failures: number;
};

function uuidParam(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** Day cutoff of each branch the user can see. */
export async function storeCutoffs(ctx: AppContext): Promise<Map<string, number>> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("stores").select("id, day_cutoff_hour").in("id", ctx.stores.map((s) => s.id));
  if (error) throw error;
  return new Map(data.map((s) => [s.id, s.day_cutoff_hour]));
}

/** Filters from the URL: only branches the user holds; the range in business days of the chosen branch. */
export async function reportFilters(ctx: AppContext, params: Params, defaultDays = 7): Promise<ReportFilters> {
  const cutoffs = await storeCutoffs(ctx);
  const requested = uuidParam(params.store);
  const store = requested && cutoffs.has(requested) ? requested : null;
  // Several branches: "today" follows the earliest cutoff, so the default range still holds the early hours of a
  // branch whose day starts at midnight (it may run ahead of branches with a later cutoff).
  const cutoff = store ? cutoffs.get(store)! : Math.min(...(cutoffs.size ? cutoffs.values() : [4]));
  const range = reportRange(params, cutoff, defaultDays);
  const compare: Compare = params.compare === "year" || params.compare === "none" ? params.compare : "prev";
  return {
    orgId: ctx.org.id, ...range, store,
    register: uuidParam(params.register), member: uuidParam(params.member),
    compare, previous: compareRange(range.from, range.to, compare),
  };
}

/** Registers and cashiers for the filter bar. */
export async function filterOptions(ctx: AppContext, store: string | null) {
  const supabase = await createClient();
  const storeIds = store ? [store] : ctx.stores.map((s) => s.id);
  const [registers, members] = await Promise.all([
    supabase.from("registers").select("id, name, store_id").in("store_id", storeIds).order("name"),
    supabase.from("org_members").select("id, user_id, role, kind").eq("org_id", ctx.org.id).eq("kind", "person"),
  ]);
  if (registers.error) throw registers.error;
  if (members.error) throw members.error;
  const { data: profiles } = await supabase.from("profiles").select("id, full_name").in("id", members.data.map((m) => m.user_id));
  const names = new Map((profiles ?? []).map((p) => [p.id, p.full_name?.trim() || null]));
  const multi = !store && ctx.stores.length > 1;
  const storeName = new Map(ctx.stores.map((s) => [s.id, s.name]));
  return {
    registers: registers.data.map((r) => ({ value: r.id, label: multi ? `${storeName.get(r.store_id)} · ${r.name}` : r.name })),
    members: members.data
      .map((m) => ({ value: m.id, label: names.get(m.user_id) ?? m.role, role: m.role }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}

/** Calls a report RPC; refused or failed calls throw (the page's error boundary shows them). */
export async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const supabase = await createClient();
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== undefined));
  // The RPC names are checked by the database; the generated types don't model jsonb results.
  const { data, error } = await (supabase.rpc as unknown as (n: string, a: object) => Promise<{ data: unknown; error: Error | null }>)(name, clean);
  if (error) throw error;
  return data as T;
}

/** Arguments every ranged report takes. */
export function rangeArgs(f: ReportFilters, range: { from: string; to: string } = f, withMember = true) {
  return {
    p_org_id: f.orgId, p_from: range.from, p_to: range.to, p_store_id: f.store, p_register_id: f.register,
    ...(withMember ? { p_member_id: f.member } : {}),
  };
}

export async function completeness(f: ReportFilters | { orgId: string; store: string | null; from?: string; to?: string }) {
  return rpc<Completeness>("report_completeness", {
    p_org_id: f.orgId, p_store_id: f.store, p_from: f.from, p_to: f.to,
  });
}
