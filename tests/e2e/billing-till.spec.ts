import { expect, test } from "@playwright/test";
import { CASHIER, newDevice, openTill, sell, sql, unlock, waitSynced } from "./till";
import { ORG, resetBilling } from "./billing";

// Grace and restriction on an offline till: the till caches the subscription schedule, keeps selling
// during grace (with a warning), and stops new sales at the cached restriction time even offline.
// A restriction made on the server reaches the till at its next pull.

const WATER = "Mineral water 600 ml";

test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  // Each test is a new device on the same register.
  sql("delete from public.register_devices");
});

test.beforeAll(() => {
  resetBilling();
  // Paid period ended 5 days ago: past due, new sales stop in 2 days (7-day grace).
  sql(`update public.subscriptions set status = 'past_due', trial_ends_at = now() - interval '40 days',
         current_period_start = now() - interval '35 days', current_period_end = now() - interval '5 days'
       where org_id = '${ORG}'`);
});

test.afterAll(() => resetBilling());

test("grace sells offline with a warning; past the cached restriction time new sales stop", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  await expect(page.getByTestId("till-billing-warning")).toContainText("new sales stop on");

  await context.setOffline(true);
  const receipt = await sell(page, WATER);
  expect(receipt).toMatch(/MAADI-R\d-\d{6}/);

  // Three days later, still offline: the till re-checks its cached schedule (every 30 s) and stops
  // new sales. (A frozen clock can't drive a full reload's boot, so the open screen is used.)
  await page.clock.setFixedTime(new Date(Date.now() + 3 * 24 * 60 * 60 * 1000));
  await expect(page.getByTestId("till-billing-paused")).toContainText("Subscription paused", { timeout: 45_000 });
  await page.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await page.keyboard.press("F9");
  await expect(page.getByText("Subscription paused: new sales are blocked until the owner pays.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay and complete/ })).toBeHidden();

  // Back online (a fresh page: the frozen test clock would stall the sync backoff): the sale made
  // during grace syncs and isn't flagged.
  await page.close();
  await context.setOffline(false);
  const fresh = await context.newPage();
  await fresh.goto("/sell");
  await unlock(fresh, CASHIER);
  await waitSynced(fresh);
  expect(sql(`select count(*) from public.sync_flags f join public.orders o on o.id = f.order_id
              where o.receipt_number = '${receipt}' and f.kind = 'billing_restricted'`)).toBe("0");
  await context.close();
});

test("a restriction made on the server reaches the till at its next pull", async ({ browser }) => {
  resetBilling();
  sql(`update public.subscriptions set admin_restricted_at = now(), admin_restricted_reason = 'E2E' where org_id = '${ORG}'`);
  const page = await (await newDevice(browser)).newPage();
  await openTill(page);
  await expect(page.getByTestId("till-billing-paused")).toBeVisible();
  await page.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await page.keyboard.press("F9");
  await expect(page.getByText("Subscription paused: new sales are blocked until the owner pays.")).toBeVisible();
  await page.context().close();
});
