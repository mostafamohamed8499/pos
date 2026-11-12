import { expect, test } from "@playwright/test";
import { CASHIER, newDevice, OWNER, PASSWORD, sql, STORE, unlock } from "./till";

// Forgot PIN on the lock screen: an owner (or manager) re-enters the account password and chooses a
// new PIN; a wrong password changes nothing; a cashier is told to ask a manager.

const NEW_PIN = "739152";

function ownerPinState() {
  return sql(`select p.failed_attempts || '|' || (p.pin_hash = extensions.crypt('${NEW_PIN}', p.pin_hash))
              from public.member_pins p join public.org_members m on m.id = p.member_id
              join auth.users u on u.id = m.user_id where u.email = '${OWNER.email}'`);
}

function restoreSeedPin() {
  sql(`update public.member_pins p set pin_hash = extensions.crypt('${OWNER.pin}', extensions.gen_salt('bf', 8)),
              failed_attempts = 0, locked_until = null, must_change = false
       from public.org_members m join auth.users u on u.id = m.user_id
       where p.member_id = m.id and u.email = '${OWNER.email}'`);
}

test.beforeEach(() => {
  restoreSeedPin();
  sql("delete from private.forgot_pin_attempts");
  sql("delete from public.register_devices");
  sql(`update public.shifts set status = 'closed', closed_at = now(), closed_by = opened_by, counted_cash = 0
       where status = 'open' and store_id = '${STORE}'`);
});

// Later specs unlock with the seed PIN: put it back whatever happened here.
test.afterAll(restoreSeedPin);

test("an owner who forgot their PIN resets it with the account password; a cashier is sent to a manager", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/sell/setup");
  await page.getByRole("button", { name: /كاشير 1/ }).click();
  await page.waitForURL("**/sell");
  await expect(page.getByText("Who is selling?")).toBeVisible();

  // A cashier has no password path.
  await page.getByRole("radio", { name: CASHIER.name }).click();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
  await expect(page.getByText(/Ask a manager or the owner to reset your PIN/)).toBeVisible();
  await expect(page.getByRole("dialog")).toBeHidden();

  // The owner: a wrong PIN first (as on a till where it was forgotten), then the reset.
  await page.getByRole("radio", { name: OWNER.name }).click();
  await page.getByPlaceholder("PIN").fill("864209");
  await page.getByPlaceholder("PIN").press("Enter");
  await expect(page.getByText("Wrong PIN.")).toBeVisible();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
  const dialog = page.getByRole("dialog");
  // Signed in as this person: the till knows the email already.
  await expect(dialog.getByLabel("Your email")).toHaveCount(0);

  // A wrong password resets nothing.
  await dialog.getByLabel("Account password").fill("not-the-password");
  await dialog.getByLabel("New PIN", { exact: true }).fill(NEW_PIN);
  await dialog.getByLabel("New PIN again").fill(NEW_PIN);
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(dialog.getByText(/Wrong email or password/)).toBeVisible();
  expect(ownerPinState()).toBe("1|false");

  // A weak PIN and a mismatch are caught before anything is sent.
  await dialog.getByLabel("Account password").fill(PASSWORD);
  await dialog.getByLabel("New PIN", { exact: true }).fill("111111");
  await dialog.getByLabel("New PIN again").fill("111111");
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(dialog.getByText(/Weak PIN/)).toBeVisible();
  await dialog.getByLabel("New PIN", { exact: true }).fill(NEW_PIN);
  await dialog.getByLabel("New PIN again").fill("739153");
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(dialog.getByText("The two PINs don't match.")).toBeVisible();

  // The right password: PIN reset, lockout cleared, this till set up, and the owner is in.
  await dialog.getByLabel("New PIN again").fill(NEW_PIN);
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(page.getByText("Who is selling?")).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Open shift" }).or(page.getByPlaceholder(/SKU/))).toBeVisible();
  expect(ownerPinState()).toBe("0|true");
  expect(
    sql(`select count(*) from public.audit_log a join auth.users u on u.id = a.actor_id
         where a.action = 'pin.reset_by_password' and u.email = '${OWNER.email}'`),
  ).toBe("1");

  // After a reload the new PIN opens the till; the old one doesn't.
  await page.reload();
  await expect(page.getByText("Who is selling?")).toBeVisible();
  await page.getByRole("radio", { name: OWNER.name }).click();
  await page.getByPlaceholder("PIN").fill(OWNER.pin);
  await page.getByPlaceholder("PIN").press("Enter");
  await expect(page.getByText("Wrong PIN.")).toBeVisible();
  await unlock(page, { name: OWNER.name, pin: NEW_PIN });
  await context.close();
});

test("on a till signed in as someone else, the owner gives their email too; another account's email is refused", async ({ browser }) => {
  const context = await newDevice(browser);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(CASHIER.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/sell/setup");
  await page.getByRole("button", { name: /كاشير 1/ }).click();
  await page.waitForURL("**/sell");
  await expect(page.getByText("Who is selling?")).toBeVisible();

  await page.getByRole("radio", { name: OWNER.name }).click();
  await page.getByRole("button", { name: "Forgot PIN?" }).click();
  const dialog = page.getByRole("dialog");
  // The cashier's own (correct) password with the cashier's email must not reset the owner's PIN.
  await dialog.getByLabel("Your email").fill(CASHIER.email);
  await dialog.getByLabel("Account password").fill(PASSWORD);
  await dialog.getByLabel("New PIN", { exact: true }).fill(NEW_PIN);
  await dialog.getByLabel("New PIN again").fill(NEW_PIN);
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(dialog.getByText(/Wrong email or password/)).toBeVisible();
  expect(ownerPinState()).toBe("0|false");

  await dialog.getByLabel("Your email").fill(OWNER.email);
  await dialog.getByLabel("Account password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Reset PIN" }).click();
  await expect(page.getByText("Who is selling?")).toBeHidden({ timeout: 30_000 });
  expect(ownerPinState()).toBe("0|true");
  // The audit row says which till session it was done from.
  expect(
    sql(`select (a.new_data -> 'via' ->> 'session_user_id') = (select id::text from auth.users where email = '${CASHIER.email}')
         from public.audit_log a where a.action = 'pin.reset_by_password' order by a.created_at desc limit 1`),
  ).toBe("t");
  // The cashier's session on the till is still signed in.
  await page.reload();
  await expect(page.getByText("Who is selling?")).toBeVisible();
  await context.close();
});
