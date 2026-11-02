import "server-only";
import type { AppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export type RegisterHealth = {
  registerId: string;
  storeId: string;
  storeName: string;
  registerName: string;
  lastSeenAt: string | null;
  pendingCount: number;
  failedCount: number;
  openFailures: number;
  openFlags: number;
  stale: boolean;
};

/** Hours a register may stay silent before the owner is alerted (organizations.sync_alert_hours). */
export async function syncAlertHours(ctx: AppContext): Promise<number> {
  const supabase = await createClient();
  const { data } = await supabase.from("organizations").select("sync_alert_hours").eq("id", ctx.org.id).maybeSingle();
  return data?.sync_alert_hours ?? 4;
}

/** Sync health of every register in the owner's/manager's branches (register_sync_status). */
export async function registerHealth(ctx: AppContext): Promise<RegisterHealth[]> {
  if (!ctx.canEdit) return [];
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("register_sync_status", { p_org_id: ctx.org.id });
  if (error) throw error;
  return data.map((r) => ({
    registerId: r.register_id,
    storeId: r.store_id,
    storeName: r.store_name,
    registerName: r.register_name,
    lastSeenAt: r.last_seen_at,
    pendingCount: r.pending_count,
    failedCount: r.failed_count,
    openFailures: Number(r.open_failures),
    openFlags: Number(r.open_flags),
    stale: r.stale,
  }));
}

export type SyncFailure = {
  clientUuid: string;
  /** sale, return, exchange, close_shift, cash_movement or pos_events. */
  kind: string;
  registerName: string;
  receiptSeq: number | null;
  total: number | null;
  hint: string | null;
  attempts: number;
  lastAt: string;
};

export type SyncFlag = {
  id: string;
  kind: string;
  createdAt: string;
  receiptNumber: string | null;
  variantName: string | null;
  detail: Record<string, unknown>;
};

/** Open failures and flags of the caller's branches (RLS limits them to owners/managers). */
export async function openSyncItems(ctx: AppContext): Promise<{ failures: SyncFailure[]; flags: SyncFlag[] }> {
  const supabase = await createClient();
  const [failuresRes, flagsRes] = await Promise.all([
    supabase
      .from("sync_failures")
      .select("client_uuid, kind, payload, hint, attempts, last_at, register:registers(name)")
      .eq("org_id", ctx.org.id)
      .is("resolved_at", null)
      .order("last_at", { ascending: false })
      .limit(100),
    supabase
      .from("sync_flags")
      .select("id, kind, created_at, detail, order:orders(receipt_number), variant:product_variants(name_ar, product:products(name_ar))")
      .eq("org_id", ctx.org.id)
      .is("resolved_at", null)
      .order("created_at", { ascending: false })
      .limit(200),
  ]);
  if (failuresRes.error) throw failuresRes.error;
  if (flagsRes.error) throw flagsRes.error;
  return {
    failures: failuresRes.data.map((f) => {
      // An exchange carries its return and its sale; the return is what failed first or together.
      const raw = f.payload as { receipt_seq?: number; expected_total?: number; amount?: number; return?: { receipt_seq?: number; expected_total?: number } };
      const p = f.kind === "exchange" ? (raw.return ?? {}) : raw;
      return {
        clientUuid: f.client_uuid,
        kind: f.kind,
        registerName: f.register?.name ?? "—",
        receiptSeq: p.receipt_seq ?? null,
        total: p.expected_total ?? (f.kind === "cash_movement" ? (raw.amount ?? null) : null),
        hint: f.hint,
        attempts: f.attempts,
        lastAt: f.last_at,
      };
    }),
    flags: flagsRes.data.map((g) => ({
      id: g.id,
      kind: g.kind,
      createdAt: g.created_at,
      receiptNumber: g.order?.receipt_number ?? null,
      variantName: g.variant ? [g.variant.product?.name_ar, g.variant.name_ar].filter(Boolean).join(" - ") : null,
      detail: (g.detail ?? {}) as Record<string, unknown>,
    })),
  };
}
