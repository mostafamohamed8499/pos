"use client";

import Dexie, { type Table } from "dexie";
import type { SellBy } from "@/lib/quantity";
import type { Cart } from "../cart/cart-reducer";
import type { TenderLine } from "../payments";

// The till's own database, one per register (`pos-{registerId}`). Everything the sell screen
// needs to work a full day without internet lives here: the catalog and settings (pulled from
// the server), the open carts and held orders, and the outbox of sales waiting to sync.
// Writes that belong together (a sale, its outbox row, the receipt counter) share one transaction.

export type MetaKey =
  | "pullCursor"
  | "lastPullAt"
  | "lastPushAt"
  | "persisted"
  | "migratedLocalStorage"
  | "claimedBy"
  /** When a pull last changed catalog or stock rows (the sell screen reloads its grid). */
  | "catalogChangedAt"
  /** Non-extractable HMAC key that binds till keys to this browser (devicePepper). */
  | "pepper";

export type MetaRow = { key: MetaKey; value: unknown };

export type RegisterConfig = {
  key: "register";
  org: {
    id: string;
    name: string;
    maxCashierDiscountBp: number;
    pricesIncludeTax: boolean;
    syncAlertHours: number;
    /** Approvals signed on the till (offline) stop here; above, the server checks the PIN online. */
    maxOfflineApprovalBp: number;
    maxOfflineApprovalAmount: number;
  };
  store: {
    id: string;
    name: string;
    code: string;
    phone: string | null;
    address: string | null;
    receiptHeader: string | null;
    receiptFooter: string | null;
    scaleFormat: unknown;
    isActive: boolean;
  };
  register: { id: string; name: string; code: string; isActive: boolean };
  /** The open shift: from the server, or opened on this device and not synced yet (`pending`). */
  shift: { id: string; openedAt: string; openedByName: string | null; pending: boolean } | null;
  updatedAt: string;
};

export type CounterRow = { key: "seq"; nextSeq: number };

export type CategoryRow = { id: string; parentId: string | null; nameAr: string; nameEn: string | null; sortOrder: number; isActive: boolean };

export type ProductRow = {
  id: string;
  categoryId: string | null;
  nameAr: string;
  nameEn: string | null;
  taxRateBp: number;
  imagePath: string | null;
  searchText: string;
  isActive: boolean;
};

export type VariantRow = {
  id: string;
  productId: string;
  nameAr: string | null;
  nameEn: string | null;
  sellBy: SellBy;
  price: number | null;
  pricePerKg: number | null;
  sku: string | null;
  barcode: string | null;
  /** Stored as a number so "0123" and "123" match (unique per org as numbers). */
  scalePlu: number | null;
  trackInventory: boolean;
  lowStockThreshold: number | null;
  sortOrder: number;
  isActive: boolean;
};

export type StockRow = { variantId: string; onHand: number };

export type CustomerRow = { id: string; name: string; phone: string | null; isActive: boolean; pending?: boolean };

/** A member who can work on this till. `wrapped` unlocks their key with their PIN (keys.ts). */
export type MemberRow = {
  memberId: string;
  userId: string;
  name: string | null;
  role: "owner" | "manager" | "cashier";
  keyId: string | null;
  wrapped: WrappedKey | null;
};

/** `bound`: the PIN was mixed with this browser's device pepper (till keys); see keys.ts. */
export type WrappedKey = { salt: string; iv: string; ct: string; iter: number; bound?: boolean };

/**
 * An owner's/manager's key enrolled on this till (enroll_till_key). Never pulled: it exists only
 * here, wrapped by their PIN, and signs only for this register.
 */
export type TillKeyRow = { memberId: string; keyId: string; wrapped: WrappedKey };

/** Local PIN throttle per member (mirrors the server's backoff). */
export type PinThrottleRow = { memberId: string; failures: number; lockedUntil: number | null; blockedKeyId?: string | null };

/** Who sells now, within one sign-in (`sessionUserId`). The key itself is only ever in memory (identity.ts). */
export type SessionRow = { key: "acting"; memberId: string; sessionUserId: string; since: string };

export type HeldRow = {
  cartUuid: string;
  cart: Cart;
  ownerMemberId: string;
  status: "held" | "resumed" | "discarded" | "sold";
  /** Server version this device last knew (+1 per change it queued). */
  version: number;
  parkedAt: string;
};

export type CartRow = { memberId: string; cart: Cart };

export type OutboxKind = "sale" | "open_shift" | "customer" | "held_save" | "held_update";

export type OutboxStatus = "pending" | "syncing" | "done" | "failed";

export type OutboxRow = {
  seq?: number;
  kind: OutboxKind;
  /** client_uuid of a sale, cart_uuid of a held order, id of a shift or customer. */
  ref: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  /** Sends without an answer or with a server error (drives the backoff). */
  attempts: number;
  /** Server errors without a key only (not "no answer"): after enough, a sale is parked as refused. */
  serverErrors?: number;
  nextAttemptAt: number;
  lastError: { hint: string | null; detail: string | null; at: string } | null;
  createdAt: string;
  result?: Record<string, unknown> | null;
  /** A refused sale the server has a copy of (sync_failures): it no longer holds sign-out. */
  reported?: boolean;
};

/** A sale as rung up on this till: what the receipt shows and what was sent. */
export type SaleRow = {
  clientUuid: string;
  receiptNumber: string;
  receiptSeq: number;
  createdAt: string;
  sellerMemberId: string;
  sellerName: string | null;
  cart: Cart;
  payments: TenderLine[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  changeDue: number;
  pricesIncludeTax: boolean;
  /** Pieces or grams sold per tracked variant (for local stock until the next pull). */
  stock: Array<{ variantId: string; quantity: number }>;
  syncStatus: OutboxStatus;
  serverReceiptNumber?: string | null;
  /** Not stored: queueSale found this cart already sold (a second tap, or a remount mid-sale). */
  alreadySold?: boolean;
};

export class PosDb extends Dexie {
  meta!: Table<MetaRow, MetaKey>;
  config!: Table<RegisterConfig, "register">;
  counter!: Table<CounterRow, "seq">;
  categories!: Table<CategoryRow, string>;
  products!: Table<ProductRow, string>;
  variants!: Table<VariantRow, string>;
  stock!: Table<StockRow, string>;
  customers!: Table<CustomerRow, string>;
  members!: Table<MemberRow, string>;
  tillKeys!: Table<TillKeyRow, string>;
  pinThrottle!: Table<PinThrottleRow, string>;
  session!: Table<SessionRow, "acting">;
  held!: Table<HeldRow, string>;
  carts!: Table<CartRow, string>;
  outbox!: Table<OutboxRow, number>;
  sales!: Table<SaleRow, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      meta: "key",
      config: "key",
      counter: "key",
      categories: "id",
      products: "id, categoryId",
      variants: "id, productId, barcode, sku, scalePlu",
      stock: "variantId",
      customers: "id, phone",
      members: "memberId, userId",
      pinThrottle: "memberId",
      session: "key",
      held: "cartUuid, status",
      carts: "memberId",
      outbox: "++seq, status, kind, ref",
      sales: "clientUuid, createdAt, syncStatus",
    });
    this.version(2).stores({ tillKeys: "memberId" });
  }
}

export const DB_PREFIX = "pos-";

const open = new Map<string, PosDb>();

/** The register's database (one instance per page). */
export function posDb(registerId: string): PosDb {
  let db = open.get(registerId);
  if (!db) {
    db = new PosDb(DB_PREFIX + registerId);
    open.set(registerId, db);
  }
  return db;
}

export async function getMeta<T>(db: PosDb, key: MetaKey): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}

export function setMeta(db: PosDb, key: MetaKey, value: unknown) {
  return db.meta.put({ key, value });
}

let fallbackDeviceId: string | null = null;

/** The till's device pepper: a non-extractable HMAC key, made once, that never leaves IndexedDB. */
export async function devicePepper(db: PosDb): Promise<CryptoKey> {
  const existing = await getMeta<CryptoKey>(db, "pepper");
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  await setMeta(db, "pepper", key);
  return key;
}

/** This browser's device id (one per browser profile, kept across register resets). */
export function deviceId(): string {
  const key = "pos:deviceId";
  try {
    let id = window.localStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      window.localStorage.setItem(key, id);
    }
    return id;
  } catch {
    // No storage: a fresh id per page; the register claim then asks a manager to move it.
    return (fallbackDeviceId ??= crypto.randomUUID());
  }
}

async function tillDatabases(): Promise<string[]> {
  return (await Dexie.getDatabaseNames()).filter((n) => n.startsWith(DB_PREFIX));
}

/**
 * Sales and changes on this device the server doesn't have yet, across every register (or one).
 * If the databases can't even be listed, it reports one pending item: never "safe" by mistake.
 */
export async function unsyncedCounts(registerId?: string): Promise<{ pending: number; failed: number }> {
  let names: string[];
  try {
    names = registerId ? [DB_PREFIX + registerId] : await tillDatabases();
  } catch {
    return { pending: 1, failed: 0 };
  }
  let pending = 0;
  let failed = 0;
  for (const name of names) {
    const db = open.get(name.slice(DB_PREFIX.length)) ?? new PosDb(name);
    pending += await db.outbox.where("status").anyOf("pending", "syncing").count();
    failed += await db.outbox.where("status").equals("failed").filter((r) => !r.reported).count();
  }
  return { pending, failed };
}

/**
 * Signed out (the login page, where no till is running): drop what the next person on this browser
 * shouldn't read, i.e. the cached till page and the members' wrapped keys. Sales are never touched;
 * the next sign-in pulls members again.
 */
export async function forgetSignedInData() {
  try {
    await caches.delete("pos-shell-v1");
  } catch {
    // no Cache Storage: nothing cached
  }
  for (const name of await tillDatabases().catch(() => [] as string[])) {
    const db = open.get(name.slice(DB_PREFIX.length)) ?? new PosDb(name);
    await db.members.clear().catch(() => {});
  }
}

/** Deletes every till database and the Phase 3 storage on this device (the device id stays). */
export async function resetDevice() {
  for (const db of open.values()) db.close();
  open.clear();
  for (const name of await tillDatabases()) await Dexie.delete(name);
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith("pos:") && key !== "pos:deviceId") window.localStorage.removeItem(key);
    }
  } catch {
    // storage blocked: nothing to clear
  }
}
