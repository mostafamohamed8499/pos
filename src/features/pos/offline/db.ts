"use client";

import type { CachedBilling } from "@/lib/billing";
import Dexie, { type Table } from "dexie";
import type { SellBy } from "@/lib/quantity";
import type { Cart } from "../cart/cart-reducer";
import type { TenderLine } from "../payments";
import type { CashBreakdown } from "@/lib/shift-math";
import type { RolePermissions } from "@/lib/permissions";
import type { RefundMethod } from "@/lib/refund";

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
  | "pepper"
  /** The register's receipt logo (data URL) and the md5 the server gave for it (pos_sync_pull v5). */
  | "printLogo"
  | "printLogoMd5";

export type MetaRow = { key: MetaKey; value: unknown };

export type RegisterConfig = {
  key: "register";
  org: {
    id: string;
    name: string;
    pricesIncludeTax: boolean;
    syncAlertHours: number;
    /** Approvals signed on the till (offline) stop here; above, the server checks the PIN online. */
    maxOfflineApprovalBp: number;
    maxOfflineApprovalAmount: number;
    /** |counted − expected| above this needs an owner/manager approval to close a drawer. */
    shiftVarianceThreshold: number;
    /** Returns older than this (and without a receipt) need return_no_receipt. */
    returnWindowDays: number;
  };
  /** The permission matrix (owner, manager, cashier). The server enforces it; the till follows it. */
  permissions: RolePermissions[];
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
  /** `printSettings`: registers.print_settings as pulled, without the logo (meta "printLogo"). */
  register: { id: string; name: string; code: string; isActive: boolean; printSettings?: unknown };
  /** The open shift: from the server, or opened on this device and not synced yet (`pending`). */
  shift: {
    id: string;
    openedAt: string;
    openedByName: string | null;
    pending: boolean;
    /** Who owns the drawer (one shift = one cashier's drawer); null for a shift from before Phase 5. */
    cashierMemberId: string | null;
    openingCash: number;
  } | null;
  /** The org's subscription schedule, kept so an offline till honours grace and stops new sales on time. */
  billing?: CachedBilling | null;
  updatedAt: string;
};

/** "seq": sale receipt numbers; "returnSeq": return receipts (…-R000001); "zSeq": Z-reports (…-Z000001). */
export type CounterRow = { key: "seq" | "returnSeq" | "zSeq"; nextSeq: number };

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
  /** The PIN was set by someone else (initial PIN, reset): a new one before selling, online. */
  mustChange?: boolean;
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

export type OutboxKind =
  | "sale"
  | "open_shift"
  | "customer"
  | "held_save"
  | "held_update"
  | "close_shift"
  | "cash_movement"
  | "return"
  | "exchange"
  | "pos_events";

/** Kinds the server keeps when it refuses them (sync_failures): never dropped, retried by managers. */
export const REPORTED_KINDS: OutboxKind[] = ["sale", "close_shift", "cash_movement", "return", "exchange", "pos_events"];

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
  /** The shift it was sold on (sales from before Phase 5 have none: matched by time). */
  shiftId?: string;
};

export type ReturnLineRow = {
  /** Its line number in the sale (1-based), or null for a return without a receipt. */
  line: number | null;
  variantId: string;
  name: string;
  sellBy: SellBy;
  quantity: number;
  /** No-receipt returns: the price it was refunded at (per piece or per kg). */
  unitPrice: number | null;
  amount: number;
  tax: number;
  disposition: "restock" | "damaged";
};

/** A return (or the return half of an exchange) made on this till. */
export type ReturnRow = {
  clientUuid: string;
  receiptNumber: string;
  receiptSeq: number;
  createdAt: string;
  shiftId: string;
  orderClientUuid: string | null;
  originalReceiptNumber: string | null;
  memberId: string;
  memberName: string | null;
  approverName: string | null;
  lines: ReturnLineRow[];
  refunds: Array<{ method: RefundMethod | "exchange"; amount: number }>;
  total: number;
  kind: "return" | "exchange";
  exchangeSaleUuid: string | null;
  syncStatus: OutboxStatus;
  serverReceiptNumber?: string | null;
};

/** What the server returned against this register's recent sales (pulled), for return limits. */
export type ReturnedRow = {
  id: string;
  returnClientUuid: string;
  orderClientUuid: string;
  line: number;
  quantity: number;
  amount: number;
  taxAmount?: number;
};

export type CashMovementRow = {
  clientUuid: string;
  shiftId: string;
  kind: "pay_in" | "pay_out" | "expense";
  amount: number;
  reason: string;
  memberId: string;
  createdAt: string;
  hasPhoto: boolean;
  syncStatus: OutboxStatus;
  /** Server id once synced (the photo is linked to it). */
  serverId?: string | null;
};

/** A receipt photo waiting to be uploaded once its movement has synced. */
export type AttachmentRow = { clientUuid: string; blob: Blob; uploaded: boolean };

export type EventRow = {
  clientUuid: string;
  shiftId: string | null;
  kind: "void_line" | "void_cart" | "no_sale" | "reprint" | "price_override";
  amount: number;
  memberId: string;
  createdAt: string;
};

/** A drawer closed on this till: what its Z-report prints (again). */
export type ClosedShiftRow = {
  id: string;
  closeUuid: string;
  /** {STORE}-{REGISTER}-Z{seq}, printed on the Z-report (the server keeps it, or flags a clash). */
  zNumber: string;
  openedAt: string;
  closedAt: string;
  cashierMemberId: string | null;
  cashierName: string | null;
  closedByName: string | null;
  openingCash: number;
  breakdown: CashBreakdown;
  counted: number;
  /** The till's own computation; the server's comes back at sync (`server`). */
  expected: number;
  terminalTotals: Record<string, number> | null;
  approvedByName: string | null;
  pendingApproval: boolean;
  server?: { expected: number; variance: number; status: string } | null;
};

/** A printout the printer didn't take (off, unplugged, out of paper): kept until printed or dismissed. */
export type PrintJobRow = {
  id: string;
  job: import("../receipt/doc").PrintJob;
  kind: import("../receipt/doc").PrintJobKind;
  /** Receipt / report number shown in the queue. */
  label: string;
  copies: number;
  reason: import("../receipt/usb-transport").PrintFailure;
  createdAt: string;
};

export class PosDb extends Dexie {
  meta!: Table<MetaRow, MetaKey>;
  config!: Table<RegisterConfig, "register">;
  counter!: Table<CounterRow, CounterRow["key"]>;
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
  returns!: Table<ReturnRow, string>;
  returned!: Table<ReturnedRow, string>;
  cashMovements!: Table<CashMovementRow, string>;
  attachments!: Table<AttachmentRow, string>;
  events!: Table<EventRow, string>;
  closedShifts!: Table<ClosedShiftRow, string>;
  printJobs!: Table<PrintJobRow, string>;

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
    this.version(3).stores({
      returns: "clientUuid, createdAt, shiftId, orderClientUuid, syncStatus",
      returned: "id, orderClientUuid",
      cashMovements: "clientUuid, shiftId",
      attachments: "clientUuid",
      events: "clientUuid, shiftId",
      closedShifts: "id, closedAt",
    });
    // Sales of a shift are found by its id (a shift opened offline gets the server's open time later).
    this.version(4).stores({ sales: "clientUuid, createdAt, syncStatus, shiftId" });
    // The reprint queue: printouts a thermal printer failed to take.
    this.version(5).stores({ printJobs: "id, createdAt" });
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
