import { createHmac } from "node:crypto";
import { expect, type Browser, type Page } from "@playwright/test";
import { newDevice, sql } from "./till";

// Helpers for the billing tests: the demo org's subscription put in a known state, sign-ins, the
// super admin's TOTP (computed here from the enrolment secret), Mailpit and signed mock webhooks.

export const ORG = "d1000000-0000-4000-8000-000000000001";
export const ADMIN_EMAIL = "admin@demo.test";
const PASSWORD = "Demo-1234"; // local seed only
const MAILPIT = "http://127.0.0.1:54324/api/v1";
// Same values as playwright.config.ts webServer.env (test-only).
export const MOCK_SECRET = "e2e-mock-secret-0123456789abcdef0123";
export const CRON_SECRET = "e2e-cron-secret-0123456789";

/** Back to the seed's state: Starter trial for 14 more days, no payments open, no admin action. */
export function resetBilling() {
  sql(`update public.billing_payments set status = 'canceled' where org_id = '${ORG}' and status in ('awaiting_receipt', 'pending')`);
  sql(`update public.subscriptions set plan_id = (select id from public.plans where code = 'starter'), billing_interval = 'month',
         status = 'trialing', trial_ends_at = now() + interval '14 days', current_period_start = null, current_period_end = null,
         admin_restricted_at = null, admin_restricted_reason = null, pending_plan_id = null, pending_interval = null,
         comp_until = null, discount_bp = 0, discount_until = null
       where org_id = '${ORG}'`);
  sql(`update public.platform_settings set providers = '{manual}'`);
}

export async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

/** RFC 6238 code (30 s, 6 digits, SHA-1) for a base32 secret. */
export function totp(secret: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** The super admin signed in with a fresh TOTP factor (enrolled through /admin/mfa). */
export async function adminWithMfa(browser: Browser): Promise<Page> {
  sql(`delete from auth.mfa_factors where user_id = (select id from auth.users where email = '${ADMIN_EMAIL}')`);
  const page = await (await newDevice(browser)).newPage();
  await signIn(page, ADMIN_EMAIL);
  await page.goto("/admin");
  await page.waitForURL("**/admin/mfa");
  const secret = (await page.getByTestId("totp-secret").textContent())!.trim();
  await page.getByLabel("Code").fill(totp(secret));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL((u) => u.pathname === "/admin");
  return page;
}

/** Waits for an email to `to` whose subject contains `subject`. */
export async function expectEmail(to: string, subject: string) {
  await expect
    .poll(async () => {
      const res = await fetch(`${MAILPIT}/search?query=${encodeURIComponent(`to:"${to}" subject:"${subject}"`)}`);
      return ((await res.json()) as { messages_count?: number; messages: unknown[] }).messages.length;
    }, { timeout: 30_000 })
    .toBeGreaterThan(0);
}

export async function clearMail() {
  await fetch(`${MAILPIT}/messages`, { method: "DELETE" });
}

/** A webhook signed like the mock gateway (src/features/billing/providers/mock.ts). */
export function mockWebhook(event: { eventId: string; paymentId: string; type: "paid" | "failed"; amount: number }) {
  const body = JSON.stringify({ event_id: event.eventId, payment_id: event.paymentId, type: event.type, amount: event.amount });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", MOCK_SECRET).update(`${t}.${body}`).digest("hex");
  return { body, headers: { "content-type": "application/json", "x-mock-signature": `t=${t},v1=${v1}` } };
}

/** A small PNG made of `seed` bytes so every receipt file is different. */
export function receiptFile(seed: string) {
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
    "hex",
  );
  return { name: "receipt.png", mimeType: "image/png", buffer: Buffer.concat([png, Buffer.from(seed)]) };
}
