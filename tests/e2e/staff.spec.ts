import { expect, test, type Browser, type Page } from "@playwright/test";
import { newDevice, OWNER, sql, STORE, tillState } from "./till";

// Staff: an owner adds a PIN-only cashier and pairs a fresh browser as a new till with a code; the
// cashier opens it with their PIN only and must choose their own. Then the cashier is deactivated
// while that till is offline: what they sell offline is refused at sync (kept and listed for
// managers), and the next pull removes them from the till.

const ORG = "d1000000-0000-4000-8000-000000000001";
const PASSWORD = "Demo-1234"; // local seed only
const WATER = "Mineral water 600 ml";
const STAFF = { name: "Sara E2E", initialPin: "204913", pin: "730194" };

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  // Room on the plan for the extra person and till; earlier runs' tills and staff out of the way.
  sql(`update public.subscriptions set plan_id = (select id from public.plans where code = 'pro') where org_id = '${ORG}'`);
  sql(`update public.registers set is_active = false where store_id = '${STORE}' and code like 'E%'`);
  sql(`update public.org_members m set status = 'disabled' from public.profiles p
       where p.id = m.user_id and p.full_name = '${STAFF.name}' and m.org_id = '${ORG}'`);
});

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

let tillPage: Page;
let ownerPage: Page;

async function pairTill(browser: Browser, owner: Page): Promise<Page> {
  const code = `E${Date.now() % 100000}`;
  await owner.goto("/settings/registers");
  await owner.getByLabel("Register name").fill(`E2E till ${code}`);
  await owner.getByLabel("Register code").fill(code);
  await owner.getByRole("button", { name: "Make a pairing code" }).click();
  const shown = (await owner.getByTestId("pairing-code").textContent())!.trim();
  expect(shown).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);

  const device = await newDevice(browser);
  const page = await device.newPage();
  // The QR's link carries the code; typed in lower case it still works.
  await page.goto(`/pair?code=${shown.toLowerCase()}`);
  await page.getByRole("button", { name: "Pair", exact: true }).click();
  await page.waitForURL("**/sell");
  await expect(page.getByText("Who is selling?")).toBeVisible();

  // The same code can't pair a second device.
  const other = await (await newDevice(browser)).newPage();
  await other.goto(`/pair?code=${shown}`);
  await other.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(other.getByText("This code was already used")).toBeVisible();
  await other.context().close();
  return page;
}

test("a PIN-only cashier opens a paired till with their PIN and must choose their own", async ({ browser }) => {
  ownerPage = await (await newDevice(browser)).newPage();
  await signIn(ownerPage, OWNER.email);

  await ownerPage.goto("/staff");
  await ownerPage.getByRole("button", { name: "Add staff" }).first().click();
  const dialog = ownerPage.getByRole("dialog");
  await dialog.getByLabel("Name").fill(STAFF.name);
  await dialog.getByLabel("Phone").fill("01098765432");
  await dialog.getByLabel("Initial PIN").fill(STAFF.initialPin);
  await dialog.getByLabel("Repeat PIN").fill(STAFF.initialPin);
  await dialog.getByRole("button", { name: "Add staff" }).click();
  await expect(ownerPage.getByRole("row", { name: new RegExp(STAFF.name) })).toContainText("Must change PIN");

  tillPage = await pairTill(browser, ownerPage);
  expect(sql(`select count(*) from public.org_members where kind = 'device' and status = 'active' and org_id = '${ORG}'`)).not.toBe("0");

  await tillPage.getByRole("radio", { name: STAFF.name }).click();
  await tillPage.getByPlaceholder("PIN").fill(STAFF.initialPin);
  await tillPage.getByPlaceholder("PIN").press("Enter");
  await expect(tillPage.getByText("Choose your own PIN")).toBeVisible({ timeout: 30_000 });
  await tillPage.getByPlaceholder("PIN").fill(STAFF.initialPin);
  await tillPage.getByPlaceholder("PIN").press("Enter");
  await expect(tillPage.getByText("Choose a different PIN.")).toBeVisible();
  await tillPage.getByPlaceholder("PIN").fill(STAFF.pin);
  await tillPage.getByPlaceholder("PIN").press("Enter");
  await expect(tillPage.getByText("Enter the new PIN again")).toBeVisible();
  await tillPage.getByPlaceholder("PIN").fill(STAFF.pin);
  await tillPage.getByPlaceholder("PIN").press("Enter");

  await tillPage.getByRole("button", { name: "Open shift" }).click({ timeout: 30_000 });
  await expect(tillPage.getByPlaceholder(/SKU/)).toBeVisible();
  expect(
    sql(`select mp.must_change from public.member_pins mp join public.org_members m on m.id = mp.member_id
         join public.profiles p on p.id = m.user_id where p.full_name = '${STAFF.name}' and m.status = 'active'`),
  ).toBe("f");
  await expect.poll(async () => (await tillState(tillPage)).pending, { timeout: 60_000 }).toBe(0);
});

test("a cashier deactivated while the till is offline: their offline sale is refused and they leave the till", async () => {
  // Keep the till's page under the service worker, then cut the network.
  await tillPage.waitForFunction(() => navigator.serviceWorker?.ready.then(() => true));
  await tillPage.context().setOffline(true);

  await ownerPage.goto("/staff");
  const row = ownerPage.getByRole("row", { name: new RegExp(STAFF.name) });
  await row.getByRole("button", { name: "Deactivate" }).click();
  await ownerPage.getByRole("alertdialog").getByRole("button", { name: "Deactivate" }).click();
  await expect(row).toContainText("Deactivated");

  // Offline, the till still has the cashier's key: the sale is kept locally.
  await tillPage.getByRole("button", { name: new RegExp(WATER) }).first().click();
  await tillPage.keyboard.press("F9");
  await tillPage.keyboard.press("Enter");
  await tillPage.getByRole("button", { name: "New order" }).click();
  expect((await tillState(tillPage)).sales.length).toBeGreaterThan(0);

  // Back online: refused (signed after the deactivation), reported, never dropped.
  await tillPage.context().setOffline(false);
  await expect.poll(async () => (await tillState(tillPage)).failed, { timeout: 90_000 }).toBeGreaterThan(0);
  await expect
    .poll(() => sql(`select count(*) from public.sync_failures f join public.registers r on r.id = f.register_id
                     where r.name like 'E2E till%' and f.resolved_at is null and f.hint = 'bad_proof'`), { timeout: 60_000 })
    .not.toBe("0");

  // The next pull drops the cashier from this till.
  await tillPage.reload();
  await expect(tillPage.getByText("Who is selling?")).toBeVisible({ timeout: 30_000 });
  await expect(tillPage.getByRole("radio", { name: STAFF.name })).toBeHidden({ timeout: 60_000 });
});
