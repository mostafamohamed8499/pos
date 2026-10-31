import type { WrappedKey } from "./db";

// Member keys. When a member sets a PIN, the browser makes a random 32-byte secret and wraps it
// with the PIN (PBKDF2-SHA256 → AES-GCM). The server keeps the secret (private schema) and hands
// the wrapped copy to the branch's tills. On a till, the PIN unwraps the secret into a
// non-extractable HMAC key that signs what that member does; the server checks the HMAC at sync
// (private.verify_proof). A wrong PIN fails the AES-GCM tag, so the PIN is never stored anywhere.
//
// Messages signed (must match the SQL exactly):
//   sale     "sale|{client_uuid}|{register_id}|{acting_member_id}|{expected_total}|{saleDigest}"
//   approve  "approve|{client_uuid}|{amount}"
//   hold     "hold|{cart_uuid}|{member_id}|{base_version}"
//   resume / discard  "{action}|{cart_uuid}|{member_id}"
//   takeover "takeover|{resume|discard}|{cart_uuid}|{new_member_id}"

export const PBKDF2_ITERATIONS = 600_000;

const encoder = new TextEncoder();

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The PBKDF2 input. A till key is `bound` to its browser: the PIN goes through an HMAC with a
 * non-extractable key that never leaves the device (devicePepper), so a copied blob can't be
 * brute-forced elsewhere, and each guess on the till costs a full PBKDF2 run.
 */
async function pinBytes(pin: string, bind: CryptoKey | null): Promise<ArrayBuffer | Uint8Array<ArrayBuffer>> {
  return bind ? crypto.subtle.sign("HMAC", bind, encoder.encode(pin)) : encoder.encode(pin);
}

async function pinKey(pin: string, salt: Uint8Array<ArrayBuffer>, iterations: number, bind: CryptoKey | null = null) {
  const base = await crypto.subtle.importKey("raw", await pinBytes(pin, bind), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** A new member key: the secret for set_my_pin and its PIN-wrapped copy. */
export async function createMemberKey(
  pin: string,
  iterations = PBKDF2_ITERATIONS,
  bind: CryptoKey | null = null,
): Promise<{ secret: string; wrapped: WrappedKey }> {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await pinKey(pin, salt, iterations, bind), secret);
  return {
    secret: toBase64(secret),
    wrapped: { salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)), iter: iterations, ...(bind ? { bound: true } : {}) },
  };
}

/** The member's signing key, or null when the PIN is wrong. */
export async function unlockMemberKey(wrapped: WrappedKey, pin: string, bind: CryptoKey | null = null): Promise<CryptoKey | null> {
  let secret: ArrayBuffer;
  try {
    secret = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(wrapped.iv) },
      await pinKey(pin, fromBase64(wrapped.salt), wrapped.iter, wrapped.bound ? bind : null),
      fromBase64(wrapped.ct),
    );
  } catch {
    return null;
  }
  return importSigningKey(new Uint8Array(secret));
}

export function importSigningKey(secret: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** HMAC-SHA256 of the message, hex (what private.verify_proof compares). */
export async function sign(key: CryptoKey, message: string): Promise<string> {
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

type DigestLine = {
  variant_id: string;
  quantity: number;
  unit_price: number;
  tax_rate_bp?: number | null;
  discount?: { kind: string; value: number } | null;
  scale_barcode?: string | null;
  price_override?: number | null;
};
type DigestPayment = { method: string; amount: number; tendered?: number | null };

/**
 * What a sale signature covers beyond its key, register, member and total: lines, order discount,
 * payments and device time, exactly as sent. Same string as private.sale_digest (SQL).
 */
export function saleDigest(p: {
  lines: DigestLine[];
  order_discount?: { kind: string; value: number } | null;
  payments?: DigestPayment[];
  client_created_at?: string | null;
}): string {
  const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const lines = p.lines
    .map((l) => {
      const parts = [l.variant_id, l.quantity, l.unit_price, s(l.tax_rate_bp), s(l.discount?.kind), s(l.discount?.value), s(l.scale_barcode)];
      // Only a line with an override signs it (concat_ws skips the null on the server).
      if (l.price_override !== null && l.price_override !== undefined) parts.push(l.price_override);
      return parts.join(":");
    })
    .join(";");
  const discount = `${s(p.order_discount?.kind)}:${s(p.order_discount?.value)}`;
  const payments = (p.payments ?? []).map((x) => [x.method, x.amount, s(x.tendered)].join(":")).join(";");
  return [lines, discount, payments, s(p.client_created_at)].join("|");
}

type ReturnDigestLine = { order_item_id?: string | null; line?: number | null; variant_id?: string | null; quantity: number; disposition?: string | null; unit_price?: number | null };

/** What a return signature covers (same string as private.return_digest). */
export function returnDigest(p: {
  order_client_uuid?: string | null;
  lines: ReturnDigestLine[];
  refund_mode?: string | null;
  refunds?: Array<{ method: string; amount: number }>;
  client_created_at?: string | null;
}): string {
  const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const lines = p.lines
    .map((l) => [s(l.order_item_id ?? l.line ?? l.variant_id), l.quantity, l.disposition ?? "restock", s(l.unit_price)].join(":"))
    .join(";");
  const refunds = (p.refunds ?? []).map((r) => `${r.method}:${r.amount}`).join(";");
  return [s(p.order_client_uuid), lines, p.refund_mode ?? "original", refunds, s(p.client_created_at)].join("|");
}

export const proofMessage = {
  sale: (clientUuid: string, registerId: string, memberId: string, expectedTotal: number, digest: string) =>
    `sale|${clientUuid}|${registerId}|${memberId}|${expectedTotal}|${digest}`,
  approve: (clientUuid: string, amount: number) => `approve|${clientUuid}|${amount}`,
  /** Any Phase 5 approval: the kind is the permission key (or "variance"). */
  approveKind: (kind: string, subject: string, amount: number, binding?: string | null) =>
    `approve|${kind}|${subject}|${amount}` + (binding ? `|${binding}` : ""),
  ret: (clientUuid: string, registerId: string, memberId: string, expectedTotal: number, digest: string) =>
    `return|${clientUuid}|${registerId}|${memberId}|${expectedTotal}|${digest}`,
  openShift: (shiftId: string, registerId: string, memberId: string, openingCash: number) =>
    `open_shift|${shiftId}|${registerId}|${memberId}|${openingCash}`,
  closeShift: (closeUuid: string, registerId: string, memberId: string, counted: number, digest: string) =>
    `close_shift|${closeUuid}|${registerId}|${memberId}|${counted}|${digest}`,
  cash: (clientUuid: string, registerId: string, memberId: string, kind: string, amount: number, reason: string) =>
    `cash|${clientUuid}|${registerId}|${memberId}|${kind}|${amount}|${reason}`,
  event: (clientUuid: string, registerId: string, memberId: string, kind: string, amount: number) =>
    `event|${clientUuid}|${registerId}|${memberId}|${kind}|${amount}`,
  hold: (cartUuid: string, memberId: string, baseVersion: number) => `hold|${cartUuid}|${memberId}|${baseVersion}`,
  update: (action: "resume" | "discard", cartUuid: string, memberId: string) => `${action}|${cartUuid}|${memberId}`,
  takeover: (action: "resume" | "discard", cartUuid: string, newMemberId: string) => `takeover|${action}|${cartUuid}|${newMemberId}`,
};

// ---------------------------------------------------------------------------
// Local PIN throttle. Same backoff as the server: every 5th failure locks the PIN for 15 min,
// doubling up to 24 h; only a correct PIN resets. After 20 failures that key is blocked on this
// till for good; setting a new PIN online (a new key) unblocks it.
// ---------------------------------------------------------------------------
export const DROP_KEY_AFTER = 20;

export function lockAfterFailure(failures: number, now: number): number | null {
  if (failures % 5 !== 0) return null;
  const minutes = Math.min(15 * 2 ** (failures / 5 - 1), 24 * 60);
  return now + minutes * 60_000;
}
