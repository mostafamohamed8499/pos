import { execFileSync } from "node:child_process";
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

// Helpers for the offline till tests: the local demo seed (supabase/seed.sql), SQL as postgres
// through the local Supabase container, and reads of the till's IndexedDB from the page.

export const CASHIER = { email: "cashier@demo.test", name: "منى الكاشير", pin: "147036" };
export const OWNER = { email: "owner@demo.test", name: "أحمد صاحب المحل", pin: "258046" };
export const PASSWORD = "Demo-1234"; // local seed only
export const STORE = "d3000000-0000-4000-8000-000000000001";

export function sql(query: string): string {
  return execFileSync("docker", ["exec", "-i", "supabase_db_pos", "psql", "-U", "postgres", "-At", "-v", "ON_ERROR_STOP=1", "-c", query], {
    encoding: "utf8",
  }).trim();
}

/** A fresh device: English UI, no auto-print. */
export async function newDevice(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: "http://localhost:3100" }]);
  await context.addInitScript(() => {
    try {
      localStorage.setItem("pos:autoPrint", "false");
    } catch {}
    window.print = () => {};
  });
  return context;
}

/** Signs in, picks the register, unlocks the till, opens a shift if needed; the SW controls the page. */
export async function openTill(page: Page, user = CASHIER, registerName = "كاشير 1") {
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/sell/setup");
  await page.getByRole("button", { name: new RegExp(registerName) }).click();
  await page.waitForURL("**/sell");
  await unlock(page, user);
  const open = page.getByRole("button", { name: "Open shift" });
  const search = page.getByPlaceholder(/SKU/);
  await expect(search.or(open)).toBeVisible();
  if (await open.isVisible()) await open.click();
  await expect(search).toBeVisible();
  // Load /sell once more under the service worker so it keeps a copy for offline boots.
  await page.waitForFunction(() => navigator.serviceWorker?.ready.then(() => true));
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await unlock(page, user);
  await expect(page.getByPlaceholder(/SKU/)).toBeVisible();
}

/** Unlocks the till (or, first time online, enrolls an owner/manager on it) with the member's PIN. */
export async function unlock(page: Page, user: { name: string; pin: string }) {
  await expect(page.getByText("Who is selling?")).toBeVisible();
  await page.getByRole("radio", { name: user.name }).click();
  await page.getByPlaceholder("PIN").fill(user.pin);
  await page.getByPlaceholder("PIN").press("Enter");
  await expect(page.getByText("Who is selling?")).toBeHidden({ timeout: 30_000 });
}

/** Adds one tile, pays the exact amount in cash, closes the receipt. */
export async function sell(page: Page, product: string, times = 1) {
  for (let i = 0; i < times; i++) await page.getByRole("button", { name: new RegExp(product) }).first().click();
  await page.keyboard.press("F9");
  await expect(page.getByRole("button", { name: /Pay and complete/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "New order" })).toBeVisible();
  const receipt = await page.getByRole("dialog").getByText(/MAADI-R\d-\d{6}/).first().textContent();
  await page.getByRole("button", { name: "New order" }).click();
  return receipt!.match(/MAADI-R\d-\d{6}(\/\d+)?/)![0];
}

export type TillState = { pending: number; failed: number; sales: Array<{ clientUuid: string; receiptNumber: string; syncStatus: string }> };

/** The till's outbox and sales, straight from IndexedDB. */
export function tillState(page: Page): Promise<TillState> {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).map((d) => d.name!).find((n) => n.startsWith("pos-"))!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = <T,>(store: string) =>
      new Promise<T[]>((resolve) => {
        const q = db.transaction(store).objectStore(store).getAll();
        q.onsuccess = () => resolve(q.result as T[]);
      });
    const outbox = await all<{ status: string }>("outbox");
    const sales = await all<{ clientUuid: string; receiptNumber: string; syncStatus: string }>("sales");
    db.close();
    return {
      pending: outbox.filter((o) => o.status === "pending" || o.status === "syncing").length,
      failed: outbox.filter((o) => o.status === "failed").length,
      sales: sales.map((s) => ({ clientUuid: s.clientUuid, receiptNumber: s.receiptNumber, syncStatus: s.syncStatus })),
    };
  });
}

export async function waitSynced(page: Page) {
  await expect.poll(async () => (await tillState(page)).pending, { timeout: 60_000 }).toBe(0);
}
