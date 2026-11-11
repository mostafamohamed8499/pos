import { expect, test, type Page } from "@playwright/test";
import { CASHIER, newDevice, openTill, OWNER, PASSWORD, sell, sql, STORE, tillState, unlock, waitSynced } from "./till";

// The Phase 4 promise: a till sells all day without internet, and no sale is lost or duplicated.

const WATER = "Mineral water 600 ml";
const CHOCOLATE = "Chocolate box";

test.beforeEach(() => {
  // Every test is a new device: release the registers from earlier runs.
  sql("delete from public.register_devices");
});

test("offline sale → reload while offline → reconnect: synced once, same receipt number", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);

  await context.setOffline(true);
  const receipt = await sell(page, WATER);
  await expect(page.getByRole("button", { name: "Sync" })).toContainText("Offline");
  expect((await tillState(page)).pending).toBe(1);

  // The till boots from the service worker's copy and its own database.
  await page.reload();
  await unlock(page, CASHIER);
  await expect(page.getByPlaceholder(/SKU/)).toBeVisible();
  const state = await tillState(page);
  expect(state.pending).toBe(1);
  const sale = state.sales.find((s) => s.receiptNumber === receipt)!;

  await context.setOffline(false);
  await waitSynced(page);
  expect(sql(`select count(*) || ' ' || bool_and(sold_offline) || ' ' || max(receipt_number) from orders where client_uuid = '${sale.clientUuid}'`)).toBe(
    `1 true ${receipt}`,
  );
  await context.close();
});

test("tab killed after the server took the sale: the resend replays it, no duplicate", async ({ browser }) => {
  const context = await newDevice(browser);
  let page = await context.newPage();
  await openTill(page);

  let calls = 0;
  context.on("request", (r) => r.url().includes("/rpc/complete_order") && calls++);
  await page.route("**/rest/v1/rpc/complete_order", async (route) => {
    await route.fetch(); // the server commits the sale...
    await page.close().catch(() => {}); // ...and the tab dies before the answer arrives
  });
  await page.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await page.keyboard.press("F9");
  await page.keyboard.press("Enter");
  await expect.poll(() => page.isClosed()).toBe(true);

  page = await context.newPage();
  await page.goto("/sell");
  await unlock(page, CASHIER);
  await waitSynced(page);
  const { sales } = await tillState(page);
  const last = sales.sort((a, b) => (a.receiptNumber < b.receiptNumber ? 1 : -1))[0];
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(sql(`select count(*) from orders where client_uuid = '${last.clientUuid}'`)).toBe("1");
  expect(sql(`select count(*) from inventory_movements m join orders o on o.id = m.order_id where o.client_uuid = '${last.clientUuid}'`)).toBe("1");
  await context.close();
});

test("answers lost three times in a row: the fourth send replays, one order and one movement", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);

  let calls = 0;
  await page.route("**/rest/v1/rpc/complete_order", async (route) => {
    calls++;
    if (calls <= 3) {
      await route.fetch(); // committed on the server, answer lost on the way back
      return route.abort("failed");
    }
    return route.continue();
  });
  const receipt = await sell(page, WATER);
  await waitSynced(page);
  expect(calls).toBe(4);
  const uuid = (await tillState(page)).sales.find((s) => s.receiptNumber === receipt)!.clientUuid;
  expect(sql(`select count(*) from orders where client_uuid = '${uuid}'`)).toBe("1");
  expect(sql(`select count(*) from inventory_movements m join orders o on o.id = m.order_id where o.client_uuid = '${uuid}'`)).toBe("1");
  await context.close();
});

test("two registers offline at once sell the last item: both sales land, stock below zero is flagged", async ({ browser }) => {
  sql(`insert into registers (org_id, store_id, name, code)
       select org_id, id, 'كاشير 2', 'R2' from stores where id = '${STORE}' on conflict do nothing`);
  // Leave one chocolate box in the branch.
  sql(`insert into inventory_movements (org_id, store_id, variant_id, qty_delta, type, created_by)
       select v.org_id, '${STORE}', v.id, 1 - coalesce(l.on_hand, 0), 'adjustment', 'd0000000-0000-4000-8000-000000000001'
       from product_variants v left join inventory_levels l on l.variant_id = v.id and l.store_id = '${STORE}'
       where v.sku = 'SWT-CHOC-BOX' and coalesce(l.on_hand, 0) <> 1`);

  const a = await newDevice(browser);
  const b = await newDevice(browser);
  const pageA = await a.newPage();
  const pageB = await b.newPage();
  await openTill(pageA, CASHIER, "كاشير 1");
  await openTill(pageB, OWNER, "كاشير 2");

  await a.setOffline(true);
  await b.setOffline(true);
  const receiptA = await sell(pageA, CHOCOLATE);
  const receiptB = await sell(pageB, CHOCOLATE);
  expect(receiptA).toMatch(/^MAADI-R1-/);
  expect(receiptB).toMatch(/^MAADI-R2-/);

  await a.setOffline(false);
  await b.setOffline(false);
  await waitSynced(pageA);
  await waitSynced(pageB);
  expect(sql(`select count(*) from orders where receipt_number in ('${receiptA}', '${receiptB}')`)).toBe("2");
  expect(sql(`select on_hand from inventory_levels l join product_variants v on v.id = l.variant_id
              where v.sku = 'SWT-CHOC-BOX' and l.store_id = '${STORE}'`)).toBe("-1");
  expect(
    Number(sql(`select count(*) from sync_flags f join orders o on o.id = f.order_id
                where f.kind = 'negative_stock' and o.receipt_number in ('${receiptA}', '${receiptB}')`)),
  ).toBeGreaterThanOrEqual(1);
  await a.close();
  await b.close();
});

test("price changed while the till is offline: the sale keeps the old price and is flagged", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  await context.setOffline(true);
  sql("update product_variants set price = 900 where sku = 'DRK-WTR-600'");
  try {
    const receipt = await sell(page, WATER);
    await context.setOffline(false);
    await waitSynced(page);
    expect(sql(`select i.unit_price || ' ' || o.total from orders o join order_items i on i.order_id = o.id where o.receipt_number = '${receipt}'`)).toBe(
      "700 700",
    );
    expect(sql(`select string_agg(f.kind, ',') from sync_flags f join orders o on o.id = f.order_id where o.receipt_number = '${receipt}'`)).toContain(
      "price_differs",
    );
    // The pull brought the new price to the till.
    await expect(page.getByRole("button", { name: new RegExp(WATER) }).first()).toContainText("9.00");
  } finally {
    sql("update product_variants set price = 700 where sku = 'DRK-WTR-600'");
  }
  await context.close();
});

async function enrollOwner(page: Page) {
  // While online, the owner sets up this till once (server checks the PIN), then the cashier is back.
  await page.getByRole("button", { name: "Switch user" }).click();
  await unlock(page, OWNER);
  await page.getByRole("button", { name: "Switch user" }).click();
  await unlock(page, CASHIER);
}

async function orderDiscount(page: Page, percent: string) {
  await page.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await page.getByRole("button", { name: "Order discount" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(percent);
  await page.getByRole("button", { name: "Apply" }).click();
  await page.keyboard.press("F9");
  await expect(page.getByText("Manager approval")).toBeVisible();
  await page.getByRole("radio", { name: OWNER.name }).click();
  await page.getByPlaceholder("PIN").fill(OWNER.pin);
  await page.getByRole("button", { name: "Approve" }).click();
}

test("offline: an owner enrolled on the till approves a discount, then switches in and sells", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  await enrollOwner(page);
  await context.setOffline(true);

  // Cashier: 20% order discount (above the cashier's 10%, within the 20% offline cap) → owner approves.
  await orderDiscount(page, "20");
  await expect(page.getByRole("button", { name: /Pay and complete/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "New order" }).click();

  // The owner takes the till with their PIN (offline) and sells.
  await page.getByRole("button", { name: "Switch user" }).click();
  await unlock(page, OWNER);
  const ownerReceipt = await sell(page, WATER);

  await context.setOffline(false);
  await waitSynced(page);
  const rows = sql(`select (select full_name from profiles where id = o.created_by) || '|' ||
                           coalesce((select full_name from profiles where id = o.discount_approved_by), '-') || '|' ||
                           (select full_name from profiles where id = o.synced_by)
                    from orders o where o.store_id = '${STORE}' order by o.created_at desc limit 2`).split("\n");
  expect(rows).toEqual([`${OWNER.name}|-|${CASHIER.name}`, `${CASHIER.name}|${OWNER.name}|${CASHIER.name}`]);
  expect(sql(`select count(*) from orders where receipt_number = '${ownerReceipt}'`)).toBe("1");
  await context.close();
});

test("above the offline approval cap the till asks for the internet; online the server approves", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  await enrollOwner(page);
  await context.setOffline(true);
  await orderDiscount(page, "50");
  await expect(page.getByText("above the offline approval limit")).toBeVisible();

  await context.setOffline(false);
  await page.getByPlaceholder("PIN").fill(OWNER.pin);
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("button", { name: /Pay and complete/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "New order" }).click();
  await waitSynced(page);
  const row = sql(`select o.discount_total || ' ' || (select full_name from profiles where id = o.discount_approved_by)
                   from orders o where o.store_id = '${STORE}' order by o.created_at desc limit 1`);
  expect(row).toBe(`350 ${OWNER.name}`);
  await context.close();
});

test("sign-out is refused while sales are unsynced, and allowed once they are sent", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  await context.setOffline(true);
  await sell(page, WATER);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("You can't sign out yet")).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();
  expect(page.url()).toContain("/sell");

  await context.setOffline(false);
  await waitSynced(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("**/login");
  await context.close();
});

test("a PIN from before the 6-digit rule must be changed at the next sign-in", async ({ browser }) => {
  sql("update member_pins set pin_length = null where member_id = 'd2000000-0000-4000-8000-000000000002'");
  const context = await newDevice(browser);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(CASHIER.email);
  await page.getByLabel("Password").fill("Demo-1234");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/change-pin");
  // Neither the app nor the till opens before the PIN is changed.
  await page.goto("/sell");
  await page.waitForURL("**/change-pin");

  await page.getByLabel("New PIN (6 digits)").fill("1470");
  await page.getByLabel("Repeat it").fill("1470");
  await expect(page.getByRole("button", { name: "Save PIN" })).toBeDisabled();
  await page.getByLabel("New PIN (6 digits)").fill(CASHIER.pin);
  await page.getByLabel("Repeat it").fill(CASHIER.pin);
  await page.getByRole("button", { name: "Save PIN" }).click();
  await page.waitForURL((u) => u.pathname === "/");
  expect(sql("select pin_length from member_pins where member_id = 'd2000000-0000-4000-8000-000000000002'")).toBe("6");
  await context.close();
});

test("a till reached by an in-app navigation (never reloaded) still boots offline", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(CASHIER.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/sell/setup");
  // Picking the register routes to /sell inside the app: no document request for the worker to keep.
  await page.getByRole("button", { name: /كاشير 1/ }).click();
  await page.waitForURL("**/sell");
  await unlock(page, CASHIER);
  // The page asks the worker to keep its document.
  await expect
    .poll(() => page.evaluate(async () => !!(await (await caches.open("pos-shell-v1")).match("/sell"))), { timeout: 20_000 })
    .toBe(true);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText("Who is selling?")).toBeVisible();
  await context.close();
});
