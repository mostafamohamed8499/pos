import { expect, test } from "@playwright/test";
import { CASHIER, newDevice, openTill, OWNER, sell, sql, STORE, unlock, waitSynced } from "./till";

// Phase 5: one shift = one cashier's drawer. The owner sells and pays out cash on their drawer
// (the slip prints); then a cashier takes over the till: they must count that drawer first (a
// handover, flagged because they aren't its owner), get its numbered Z-report, and open their own
// drawer with the counted cash.

const WATER = "Mineral water 600 ml"; // 7 EGP

test.beforeEach(() => {
  sql("delete from public.register_devices");
  // Start from no open drawer on the register, so the owner opens one.
  sql(`update public.shifts set status = 'closed', closed_at = now(), closed_by = opened_by, counted_cash = 0
       where status = 'open' and store_id = '${STORE}'`);
});

test("a cashier taking over the owner's till counts the drawer first; Z number, slip and new drawer", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await openTill(page, OWNER);
  await sell(page, WATER);

  // Pay-out of 2 EGP: auto-print is off, so the confirmation offers the slip.
  await page.getByRole("button", { name: "Drawer" }).click();
  await page.getByRole("menuitem", { name: "Cash in / out" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: "Pay out" }).click();
  await dialog.getByLabel("Amount (EGP)").fill("2");
  await dialog.getByRole("button", { name: "Transport" }).click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Print slip" }).click();
  await expect(page.locator("#pos-print")).toContainText("Pay out SLIP");
  await expect(page.locator("#pos-print")).toContainText("Transport");

  // The cashier unlocks the same till: the drawer is the owner's.
  await page.getByRole("button", { name: /Switch user/ }).click();
  await unlock(page, CASHIER);
  await expect(page.getByText(`The drawer belongs to ${OWNER.name}`)).toBeVisible();
  await expect(page.getByPlaceholder(/SKU/)).toBeHidden();

  // Blind count: 7 sold − 2 paid out = 5 EGP.
  await page.getByRole("button", { name: "Count the drawer" }).click();
  await dialog.getByLabel("How many 5 EGP").fill("1");
  await dialog.getByRole("button", { name: "Next" }).click();
  await dialog.getByRole("button", { name: "Close shift" }).click();
  await expect(dialog.getByText("Z-REPORT (end of shift)").first()).toBeVisible();
  const z = (await dialog.getByText(/MAADI-R1-Z\d{6}/).first().textContent())!.trim();
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();

  // The next drawer is the cashier's, opened with what was counted.
  await expect(page.getByLabel("Cash in the drawer at start (EGP)")).toHaveValue("5.00");
  await page.getByRole("button", { name: "Open shift" }).click();
  await expect(page.getByPlaceholder(/SKU/)).toBeVisible();
  await waitSynced(page);

  const cashier = sql(`select m.id from org_members m join auth.users u on u.id = m.user_id where u.email = '${CASHIER.email}'`);
  const owner = sql(`select m.id from org_members m join auth.users u on u.id = m.user_id where u.email = '${OWNER.email}'`);
  const closed = sql(`select id || ' ' || z_number || ' ' || counted_cash || ' ' || expected_cash || ' ' || cash_difference || ' '
                      || cashier_member_id from shifts where store_id = '${STORE}' and z_number = '${z}'`).split(" ");
  expect(closed.slice(1)).toEqual([z, "500", "500", "0", owner]);
  expect(sql(`select string_agg(kind, ',') from sync_flags where detail ->> 'shift_id' = '${closed[0]}'`)).toBe("closed_by_other");
  expect(sql(`select kind || ' ' || amount from cash_movements where shift_id = '${closed[0]}'`)).toBe("pay_out 200");
  expect(sql(`select cashier_member_id || ' ' || opening_cash from shifts where store_id = '${STORE}' and status = 'open'
              and register_id = (select register_id from shifts where id = '${closed[0]}')`)).toBe(`${cashier} 500`);
  await context.close();
});
