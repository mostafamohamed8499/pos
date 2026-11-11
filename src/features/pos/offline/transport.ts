"use client";

import type { CachedBilling } from "@/lib/billing";
import { createClient } from "@/lib/supabase/client";
import type { Json } from "@/types/database";
import type { RolePermissions } from "@/lib/permissions";

// Every call the till makes to the server while syncing. Each answer is sorted into what the
// sync engine needs to decide: done, try again later (network, server busy), sign in again
// (auth), or refused for good (an error key from our RPCs: retrying won't help).

export type Outcome<T> =
  | { ok: true; data: T }
  | { ok: false; kind: "network" | "auth" | "transient" | "permanent"; hint: string | null; detail: string | null };

/** A request with no answer within this time counts as a network failure (safe to resend). */
const TIMEOUT_MS = 20_000;

type PgError = { code?: string; hint?: string | null; details?: string | null; message?: string };

export function classify(error: PgError | null, status: number): Exclude<Outcome<never>, { ok: true }> {
  const hint = error?.hint || null;
  const detail = error?.details || null;
  if (hint && hint !== "network") return { ok: false, kind: "permanent", hint, detail };
  const code = error?.code ?? "";
  if (status === 401 || code === "28000" || code.startsWith("PGRST30")) return { ok: false, kind: "auth", hint: null, detail };
  // supabase-js reports a failed fetch (no answer) as status 0 with an empty code.
  if (!status || !code) return { ok: false, kind: "network", hint: null, detail };
  // Bad data, a broken constraint or a refused request repeats on every retry: refused, not "try later".
  if (/^(22|23|42)/.test(code) || code.startsWith("PGRST1") || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
    return { ok: false, kind: "permanent", hint: code, detail: detail ?? error?.message ?? null };
  }
  return { ok: false, kind: "transient", hint: null, detail: detail ?? error?.message ?? code };
}

const client = () => createClient();

// The generated types know every RPC; the transport stays generic on purpose.
type AnyRpc = (
  fn: string,
  args: unknown,
) => { abortSignal(signal: AbortSignal): PromiseLike<{ data: unknown; error: PgError | null; status: number }> };

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<Outcome<T>> {
  try {
    const supabase = client();
    const call = supabase.rpc.bind(supabase) as unknown as AnyRpc;
    const res = await call(fn, args).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    if (res.error) return classify(res.error, res.status);
    return { ok: true, data: res.data as T };
  } catch {
    return { ok: false, kind: "network", hint: null, detail: null };
  }
}

export type SaleAnswer = { order_id: string; receipt_number: string; replayed: boolean; flags?: number };
export type ReturnAnswer = { return_id: string | null; receipt_number: string | null; total?: number; replayed: boolean; dismissed?: boolean };
export type CloseAnswer = { shift_id: string; replayed: boolean; counted_cash: number; expected_cash: number; variance: number; variance_status: string };

/** A receipt found online (another register or branch): what is left to return on each line. */
export type FoundOrder = {
  order: { id: string; client_uuid: string; receipt_number: string; store_id: string; completed_at: string; total: number;
    returned_total: number; seller_name: string | null };
  items: Array<{ id: string; line: number; variant_id: string; name_ar: string; name_en: string | null; sell_by: "unit" | "weight";
    quantity: number; unit_price: number; line_total: number; tax_amount: number; returned_quantity: number;
    returned_amount: number; returned_tax: number }>;
  refundable: Record<string, number>;
};
export type HeldAnswer = { ok: boolean; reason?: string; version?: number };

export type PullAnswer = {
  upper: string;
  after: Record<string, [string, string]>;
  has_more: boolean;
  categories: Array<{ id: string; parent_id: string | null; name_ar: string; name_en: string | null; sort_order: number; is_active: boolean }>;
  products: Array<{
    id: string; category_id: string | null; name_ar: string; name_en: string | null; tax_rate_bp: number;
    image_path: string | null; search_text: string; is_active: boolean;
  }>;
  variants: Array<{
    id: string; product_id: string; name_ar: string | null; name_en: string | null; sell_by: "unit" | "weight";
    price: number | null; price_per_kg: number | null; sku: string | null; barcode: string | null; scale_plu: string | null;
    track_inventory: boolean; low_stock_threshold: number | null; sort_order: number; is_active: boolean;
  }>;
  customers: Array<{ id: string; name: string; phone: string | null; is_active: boolean }>;
  stock: Array<{ variant_id: string; on_hand: number }>;
  held: Array<{
    cart_uuid: string; owner_member_id: string; owner_user_id: string; cart: unknown;
    status: "held" | "resumed" | "discarded" | "sold"; version: number; parked_at: string;
  }>;
  org: {
    id: string; name: string; prices_include_tax: boolean; sync_alert_hours: number;
    max_offline_approval_bp: number; max_offline_approval_amount: number;
    shift_variance_threshold: number; return_window_days: number;
  };
  permissions: RolePermissions[];
  /** What was returned (on any register) against this register's sales of the last 30 days. */
  returned: Array<{
    id: string; return_client_uuid: string; order_client_uuid: string; order_item_id: string; line: number;
    quantity: number; amount: number; tax_amount: number;
  }>;
  last_return_seq: number;
  last_z_seq: number;
  /** The org's billing state (pos_sync_pull v4); null for orgs without a subscription. */
  billing?: CachedBilling | null;
  store: {
    id: string; name: string; code: string; phone: string | null; address: string | null; receipt_header: string | null;
    receipt_footer: string | null; scale_barcode: unknown; is_active: boolean;
  };
  register: { id: string; name: string; code: string; is_active: boolean; /** pos_sync_pull v5. */ print_settings?: unknown };
  last_seq: number;
  shift: {
    id: string; opened_at: string; opened_by_name: string | null; cashier_member_id: string | null; opening_cash: number;
  } | null;
  device: { device_id: string; last_seen_at: string } | null;
  members: Array<{
    member_id: string; user_id: string; name: string | null; role: "owner" | "manager" | "cashier";
    key_id: string | null; wrapped: { salt: string; iv: string; ct: string; iter: number } | null;
    /** The PIN was set by someone else: the member chooses a new one before selling. */
    must_change?: boolean;
  }>;
  /** Owner/manager keys enrolled on this register that still work. */
  till_keys: Array<{ key_id: string; member_id: string }>;
};

export const transport = {
  completeOrder: (payload: Record<string, unknown>) => rpc<SaleAnswer>("complete_order", { p_order: payload as Json }),

  openShift: (p: { registerId: string; openingCash: number; clientUuid: string; shiftId: string; actor?: Record<string, unknown> }) =>
    rpc<string>("open_shift", {
      p_register_id: p.registerId,
      p_opening_cash: p.openingCash,
      p_client_uuid: p.clientUuid,
      p_shift_id: p.shiftId,
      p_actor: (p.actor ?? null) as Json,
    }),

  closeShift: (payload: Record<string, unknown>) => rpc<CloseAnswer>("close_shift", { p: payload as Json }),
  recordCashMovement: (payload: Record<string, unknown>) => rpc<{ id: string; replayed: boolean }>("record_cash_movement", { p: payload as Json }),
  completeReturn: (payload: Record<string, unknown>) => rpc<ReturnAnswer>("complete_return", { p: payload as Json }),
  completeExchange: (payload: Record<string, unknown>) =>
    rpc<{ sale?: SaleAnswer; return?: ReturnAnswer; dismissed?: boolean }>("complete_exchange", { p: payload as Json }),
  recordPosEvents: (payload: Record<string, unknown>) => rpc<{ recorded: number }>("record_pos_events", { p: payload as Json }),
  findOrderForReturn: (storeId: string, receiptNumber: string) =>
    rpc<FoundOrder | null>("find_order_for_return", { p_store_id: storeId, p_receipt_number: receiptNumber }),

  /** Uploads a receipt photo of a synced cash movement, then links it (once). */
  async attachCashPhoto(p: { orgId: string; storeId: string; movementId: string; blob: Blob }): Promise<Outcome<null>> {
    try {
      const supabase = client();
      const path = `${p.orgId}/${p.storeId}/cash/${p.movementId}.webp`;
      const up = await supabase.storage.from("cash-receipts").upload(path, p.blob, { contentType: "image/webp", upsert: false });
      // Uploaded before (a retry after a lost answer): link it anyway.
      if (up.error && !/exists|duplicate/i.test(up.error.message)) return { ok: false, kind: "transient", hint: null, detail: up.error.message };
      return rpc<null>("attach_cash_movement_photo", { p_id: p.movementId, p_path: path });
    } catch {
      return { ok: false, kind: "network", hint: null, detail: null };
    }
  },

  /** A customer added on the till. A phone already on file returns that customer's id. */
  async addCustomer(c: { id: string; orgId: string; name: string; phone: string | null }): Promise<Outcome<{ id: string }>> {
    const supabase = client();
    try {
      const mine = await supabase.from("customers").select("id").eq("id", c.id).maybeSingle();
      if (mine.error) return classify(mine.error, mine.status);
      if (mine.data) return { ok: true, data: { id: mine.data.id } };
      if (c.phone) {
        const same = await supabase.from("customers").select("id").eq("org_id", c.orgId).eq("phone", c.phone).maybeSingle();
        if (same.error) return classify(same.error, same.status);
        if (same.data) return { ok: true, data: { id: same.data.id } };
      }
      const res = await supabase.from("customers").insert({ id: c.id, org_id: c.orgId, name: c.name, phone: c.phone });
      // A 4xx (bad phone, RLS) won't pass on a retry either.
      const refused = res.status >= 400 && res.status < 500 && res.status !== 401;
      if (res.error) return classify(refused ? { ...res.error, hint: res.error.hint || "customer_rejected" } : res.error, res.status);
      return { ok: true, data: { id: c.id } };
    } catch {
      return { ok: false, kind: "network", hint: null, detail: null };
    }
  },

  saveHeld: (req: Record<string, unknown>) => rpc<HeldAnswer>("save_held_order", { p_req: req as Json }),
  updateHeld: (req: Record<string, unknown>, action: "resume" | "discard") =>
    rpc<HeldAnswer>("update_held_order", { p_req: req as Json, p_action: action }),

  reportFailure: (payload: Record<string, unknown>, hint: string | null, detail: string | null, kind = "sale") =>
    rpc<null>("report_sync_failure", { p_payload: payload as Json, p_hint: hint, p_detail: detail, p_kind: kind }),

  /** The register's receipt logo (read from its own row: the pull only carries the logo's md5). */
  async printLogo(registerId: string): Promise<Outcome<string | null>> {
    try {
      const res = await client().from("registers").select("logo:print_settings->>logo").eq("id", registerId).maybeSingle();
      if (res.error) return classify(res.error, res.status);
      return { ok: true, data: (res.data as { logo: string | null } | null)?.logo ?? null };
    } catch {
      return { ok: false, kind: "network", hint: null, detail: null };
    }
  },

  pull: (registerId: string, since: string, upper: string | null, after: Record<string, unknown> | null) =>
    rpc<PullAnswer>("pos_sync_pull", { p_register_id: registerId, p_since: since, p_upper: upper, p_after: after as Json, p_limit: 1000 }),

  heartbeat: (p: { registerId: string; deviceId: string; pending: number; failed: number; oldestPending: string | null; appVersion: string }) =>
    rpc<{ ok: boolean; reason?: string }>("register_heartbeat", {
      p_register_id: p.registerId,
      p_device_id: p.deviceId,
      p_pending: p.pending,
      p_failed: p.failed,
      p_oldest_pending: p.oldestPending,
      p_app_version: p.appVersion,
    }),

  /** One held order as the server has it (after a held change was refused). */
  async heldOrder(cartUuid: string): Promise<Outcome<PullAnswer["held"][number] | null>> {
    try {
      const res = await client()
        .from("held_orders")
        .select("cart_uuid, owner_member_id, owner_user_id, cart, status, version, parked_at")
        .eq("cart_uuid", cartUuid)
        .maybeSingle();
      if (res.error) return classify(res.error, res.status);
      return { ok: true, data: res.data as PullAnswer["held"][number] | null };
    } catch {
      return { ok: false, kind: "network", hint: null, detail: null };
    }
  },

  /** Enrolls an owner/manager on this till: the server checks their PIN (throttled, audited). */
  enrollTillKey: (p: { registerId: string; deviceId: string; memberId: string; pin: string; secret: string; wrapped: unknown }) =>
    rpc<{ ok: boolean; key_id?: string; reason?: string }>("enroll_till_key", {
      p_register_id: p.registerId,
      p_device_id: p.deviceId,
      p_member_id: p.memberId,
      p_pin: p.pin,
      p_secret: p.secret,
      p_wrapped: p.wrapped as Json,
    }),

  /** A member replaces a PIN someone else set (online): the server checks the current PIN. */
  changePinOnTill: (p: {
    registerId: string; deviceId: string; memberId: string; oldPin: string; newPin: string; secret: string; wrapped: unknown;
  }) =>
    rpc<{ ok: boolean; key_id?: string; reason?: string }>("change_pin_on_till", {
      p_register_id: p.registerId,
      p_device_id: p.deviceId,
      p_member_id: p.memberId,
      p_old_pin: p.oldPin,
      p_new_pin: p.newPin,
      p_secret: p.secret,
      p_wrapped: p.wrapped as Json,
    }),

  /** An approval checked by the server (online): no offline cap. */
  requestApproval: (p: { storeId: string; clientUuid: string; approverMemberId: string; pin: string; amount: number }) =>
    rpc<{ ok: boolean; approval_id?: string; reason?: string }>("request_discount_approval", {
      p_store_id: p.storeId,
      p_order_client_uuid: p.clientUuid,
      p_approver_member_id: p.approverMemberId,
      p_pin: p.pin,
      p_amount: p.amount,
    }),

  /** Any Phase 5 approval checked by the server (online): kind = permission key or "variance". */
  requestKindApproval: (p: {
    storeId: string; kind: string; subject: string; approverMemberId: string; pin: string; amount: number; binding?: string | null;
  }) =>
    rpc<{ ok: boolean; approval_id?: string; reason?: string }>("request_approval", {
      p_store_id: p.storeId,
      p_kind: p.kind,
      p_subject: p.subject,
      p_approver_member_id: p.approverMemberId,
      p_pin: p.pin,
      p_amount: p.amount,
      p_binding: p.binding ?? null,
    }),

  claim: (registerId: string, deviceId: string, force: boolean) =>
    rpc<{ ok: boolean; last_seq?: number; reason?: string; last_seen_at?: string; pending_count?: number }>("claim_register", {
      p_register_id: registerId,
      p_device_id: deviceId,
      p_force: force,
    }),

  /** One refresh attempt after an auth error (the refresh token outlives a long offline day). */
  async refreshSession(): Promise<boolean> {
    try {
      const { data, error } = await client().auth.refreshSession();
      return !error && !!data.session;
    } catch {
      return false;
    }
  },
};

export type Transport = typeof transport;
