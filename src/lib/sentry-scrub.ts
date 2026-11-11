// PII scrubbing for Sentry (server, edge and browser). Nothing personal leaves the app: emails, phone
// numbers, PIN-like digit runs, tokens in URLs (/invite/<token>, ?code=, ?v=, sign-in hashes), auth headers,
// cookies and request bodies (Server Actions carry PINs, carts and customer data). Org/user ids are opaque
// uuids and stay. Pure functions, unit-tested in tests/unit/sentry-scrub.test.ts.

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Egyptian mobiles/landlines (+20 / 0020 / 0…), with spaces or dashes, and any run of 6+ digits
// (PINs, phone numbers in other shapes). Uuids are hex groups of other lengths, so they survive.
const PHONE = /(?:\+|00)?20[\s-]?\d{2,3}[\s-]?\d{3,4}[\s-]?\d{3,4}|\b0\d{1,2}[\s-]?\d{3,4}[\s-]?\d{4}\b/g;
const DIGITS = /(?<![0-9a-fA-F-])\d{6,}(?![0-9a-fA-F-])/g;
const SECRET_PATH = /\/(invite|pair|auth\/confirm)\/[^/?#\s"']+/g;
const QUERY = /([?&#])([^=&#\s"']+)=([^&#\s"']*)/g;
// Tokens that may sit in an error message: JWTs, Supabase keys, Resend keys.
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const API_KEY = /\b(?:sb_(?:secret|publishable)_|re_)[\w-]{10,}/g;

export const REDACTED = "[redacted]";

export function scrubString(value: string): string {
  return value
    .replace(SECRET_PATH, (_m, p: string) => `/${p}/${REDACTED}`)
    .replace(QUERY, (_m, sep: string, key: string) => `${sep}${key}=${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(API_KEY, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(PHONE, REDACTED)
    .replace(DIGITS, REDACTED);
}

// Keys whose values are dropped wherever they appear (never Sentry's own keys like name/version/type).
const DROP_KEYS = /^(authorization|cookie|set-cookie|x-supabase-auth|apikey|password|p_pin|p_current_pin|p_new_pin|pin|pin_hash|pairing_code|p_code|secret|token|access_token|refresh_token|proof|wrapped|email|to_email|phone)$/i;

/** Deep copy with every string scrubbed and sensitive keys dropped (depth-limited). */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = DROP_KEYS.test(k) ? REDACTED : scrubValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

type Scrubbable = {
  request?: { url?: string; query_string?: unknown; cookies?: unknown; headers?: unknown; data?: unknown; env?: unknown };
  user?: { id?: string | number };
};

/** beforeSend / beforeSendTransaction: keeps the event's shape, scrubs every string in it. */
export function scrubEvent<T extends Scrubbable>(event: T): T {
  const e = scrubValue(event) as T;
  if (e.request) {
    delete e.request.cookies;
    delete e.request.data;
    delete e.request.query_string;
    delete e.request.env;
    e.request.headers = undefined;
  }
  // Only the opaque user id, never email / IP / username.
  e.user = event.user?.id ? { id: String(event.user.id) } : undefined;
  return e;
}

/** beforeBreadcrumb: scrub messages and data (fetch/xhr URLs, console text, navigation targets). */
export function scrubBreadcrumb<T extends object>(crumb: T): T {
  return scrubValue(crumb) as T;
}
