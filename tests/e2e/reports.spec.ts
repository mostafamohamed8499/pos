import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import readExcelFile from "read-excel-file/node";
import { CASHIER, newDevice, OWNER, openTill, sell, sql, STORE, waitSynced } from "./till";

// Phase 6: a sale rung up on the till reaches the dashboard and the sales report; the Excel file and the
// print view carry the same totals; a till holding unsynced sales raises the "incomplete" warning;
// cashiers see no reports.

const PASSWORD = "Demo-1234"; // local seed only
const WATER = "Mineral water 600 ml";

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

/** Today's (business day) sales total of the demo branch, in piasters, straight from the raw rows. */
function todayTotal(): number {
  return Number(sql(`select coalesce(sum(o.total), 0) from public.orders o join public.stores s on s.id = o.store_id
    where o.store_id = '${STORE}' and o.status = 'completed'
      and private.business_date(coalesce(o.client_created_at, o.completed_at, o.created_at), s.day_cutoff_hour)
          = private.business_date(now(), s.day_cutoff_hour)`));
}

const egp = (piasters: number) =>
  new Intl.NumberFormat("en-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(piasters / 100);

test.beforeEach(() => {
  sql("delete from public.register_devices");
});

test("a till sale shows on the dashboard and in the sales report, Excel and print", async ({ browser }) => {
  const till = await newDevice(browser);
  const tillPage = await till.newPage();
  await openTill(tillPage);
  await sell(tillPage, WATER);
  await waitSynced(tillPage);
  const total = todayTotal();
  expect(total).toBeGreaterThan(0);

  const office = await newDevice(browser);
  const page = await office.newPage();
  await signIn(page, OWNER.email);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  await expect(page.getByText(egp(total)).first()).toBeVisible();

  // Sales report for today: the totals row, then the Excel file.
  await page.goto("/reports/sales");
  const today = sql(`select private.business_date(now(), day_cutoff_hour) from public.stores where id = '${STORE}'`);
  await page.goto(`/reports/sales?from=${today}&to=${today}&store=${STORE}&compare=none`);
  await expect(page.locator("tfoot")).toContainText(egp(total));
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Excel" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`sales-${today}-${today}.xlsx`);
  const sheets = await readExcelFile(await readFile((await file.path())!));
  const summary = sheets.find((s) => s.sheet.includes("Summary"))!;
  // The sheet's title row is "Sales" too; the measure comes after it.
  const salesRow = summary.data.findLast((r) => r[0] === "Sales")!;
  expect(salesRow[1]).toBeCloseTo(total / 100, 2);
  const byDay = sheets.find((s) => s.sheet.includes("By day"))!;
  const totals = byDay.data.at(-1)!;
  expect(totals[0]).toBe("Total");
  expect(totals).toContain(total / 100);

  // Print / PDF: no sidebar or filters, the period and branch printed.
  await page.emulateMedia({ media: "print" });
  await expect(page.locator('[data-slot="sidebar-container"]')).toBeHidden();
  await expect(page.getByRole("button", { name: "Excel" })).toBeHidden();
  await expect(page.getByText(/^Period:/)).toBeVisible();
  await page.emulateMedia({ media: "screen" });

  // A till holding unsynced sales: every report says the numbers may be incomplete.
  sql(`update public.register_devices set pending_count = 2, oldest_pending_at = now() where store_id = '${STORE}'`);
  await page.reload();
  await expect(page.getByText(/Numbers may be incomplete: sales not synced yet/)).toBeVisible();
  await page.goto("/");
  await expect(page.getByText(/Numbers may be incomplete: sales not synced yet/)).toBeVisible();
  sql("update public.register_devices set pending_count = 0, oldest_pending_at = null");

  await till.close();
  await office.close();
});

test("cashiers see no reports", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await signIn(page, CASHIER.email);
  await page.goto("/reports/sales");
  await page.waitForURL((u) => u.pathname === "/");
  await expect(page.getByRole("heading", { name: "Today" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Reports" })).toBeHidden();
  await context.close();
});
