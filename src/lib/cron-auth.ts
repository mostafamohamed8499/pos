import "server-only";
import { timingSafeEqual } from "node:crypto";

/**
 * Scheduled routes (Vercel Cron sends "Authorization: Bearer $CRON_SECRET" by itself). Refused when the
 * secret is unset or shorter than 16 characters, so a missing env var never opens the route.
 */
export function cronAuthorized(authorization: string | null, secret = process.env.CRON_SECRET ?? ""): boolean {
  const given = authorization ?? "";
  const expected = `Bearer ${secret}`;
  if (secret.length < 16 || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
