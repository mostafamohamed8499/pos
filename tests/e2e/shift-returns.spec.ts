import { expect, test } from "@playwright/test";
import { newDevice, openTill, sql, waitSynced } from "./till";

// Phase 5 offline: a return and an exchange of a synced sale while the internet is down, then a
// blind count that doesn't match twice and is left for the manager. Everything syncs once back.

const WATER = "Mineral water 600 ml";
const CHOCOLATE = "Chocolate box";

test.beforeAll(() => {
  // Cashiers' refunds need a manager by default; this test is about the offline path, not the PIN.
  sql("update public.role_permissions set refund = 'allow', refund_limit = null where role = 'cashier'");
});

test.afterAll(() => {
  sql("update public.role_permissions set refund = 'approve', refund_limit = 0 where role = 'cashier'");
});

test.beforeEach(() => {
  sql("delete from public.register_devices");
});

test("offline return + exchange, blind count left pending: all synced, never more returned than sold", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page);
  // Two boxes in one line (a second tap would hit the cart line of the same name).
  await page.getByRole("button", { name: new RegExp(CHOCOLATE) }).first().click();
  await page.keyboard.press("+");
  await page.keyboard.press("F9");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "New order" })).toBeVisible();
  const receipt = (await page.getByRole("dialog").getByText(/MAADI-R\d-\d{6}/).first().textContent())!.match(/MAADI-R\d-\d{6}/)![0];
  await page.getByRole("button", { name: "New order" }).click();
  await waitSynced(page);
  expect(sql(`select quantity from order_items i join orders o on o.id = i.order_id where o.receipt_number = '${receipt}'`)).toBe("2");
  const order = sql(`select client_uuid from orders where receipt_number = '${receipt}'`);

  await context.setOffline(true);
  const dialog = page.getByRole("dialog");
  const qty = dialog.getByLabel(/Quantity to return of/);

  // A plain return of one box, refunded in cash.
  await page.keyboard.press("F7");
  await dialog.getByRole("button", { name: new RegExp(receipt) }).click();
  await qty.fill("1");
  await dialog.getByRole("radio", { name: "Cash" }).click();
  await dialog.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(page.getByText(/^Refunded/).first()).toBeVisible();

  // The second box: asking for two is refused on the till, one goes to an exchange for water.
  await page.keyboard.press("F7");
  await dialog.getByRole("button", { name: new RegExp(receipt) }).click();
  await qty.fill("2");
  await expect(dialog.getByText("More than is left")).toBeVisible();
  await qty.fill("1");
  await dialog.getByRole("button", { name: "Exchange" }).click();
  await expect(page.getByText(/Exchange for receipt/).first()).toBeVisible();
  await page.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await page.keyboard.press("F9");
  await page.keyboard.press("Enter"); // the credit covers it: nothing to pay
  await expect(page.getByText(/Give the customer/).first()).toBeVisible();
  await page.getByRole("button", { name: "New order" }).click();

  // End of shift: a wrong count twice, then left for the manager.
  const count = async () => {
    await dialog.getByLabel("How many 200 EGP").fill("9");
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByRole("button", { name: "Close shift" }).click();
  };
  await page.getByRole("button", { name: "Drawer" }).click();
  await page.getByRole("menuitem", { name: "End shift" }).click();
  await expect(dialog.getByText(/expected amount isn't shown/)).toBeVisible();
  await count();
  await dialog.getByRole("button", { name: "Count again" }).click();
  await count();
  await dialog.getByRole("button", { name: "Close and leave for the manager" }).click();
  await expect(page.getByText("Waiting for a manager's approval").first()).toBeVisible();

  await context.setOffline(false);
  await waitSynced(page);
  expect(sql(`select count(*) || ' ' || sum(ri.quantity) || ' ' || string_agg(r.kind, ',' order by r.kind)
              from returns r join return_items ri on ri.return_id = r.id where r.order_client_uuid = '${order}'`)).toBe(
    "2 2 exchange,return",
  );
  expect(sql(`select returned_total = total from orders where client_uuid = '${order}'`)).toBe("t");
  expect(sql("select variance_status || ' ' || counted_cash from shifts where status = 'closed' order by closed_at desc limit 1")).toBe(
    "pending 180000",
  );
  await context.close();
});
