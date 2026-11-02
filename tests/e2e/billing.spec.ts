import { expect, test, type Page } from "@playwright/test";
import { newDevice, OWNER, sql, STORE } from "./till";
import { adminWithMfa, ADMIN_EMAIL, clearMail, expectEmail, ORG, receiptFile, resetBilling, signIn } from "./billing";

// Manual payments: the owner picks a plan, transfers, uploads the receipt with a reference; the super
// admin (MFA) approves or rejects; a reference can't be used twice; a downgrade over the new plan's
// limits is refused with what doesn't fit; a platform admin without MFA never reaches the panel.

test.describe.configure({ mode: "serial" });

const REF = `E2E-IP-${Date.now()}`;
let owner: Page;
let admin: Page;

test.beforeAll(async () => {
  resetBilling();
  sql(`update public.platform_settings set payment_instructions = jsonb_set(payment_instructions, '{instapay}', '"pos-billing@instapay"')`);
  sql(`update public.registers set is_active = false where store_id = '${STORE}' and code like 'X%'`);
  await clearMail();
});

test.afterAll(() => {
  sql(`update public.registers set is_active = false where store_id = '${STORE}' and code like 'X%'`);
  resetBilling();
});

test("a platform admin without MFA is sent to verify, never into the panel", async ({ browser }) => {
  sql(`delete from auth.mfa_factors where user_id = (select id from auth.users where email = '${ADMIN_EMAIL}')`);
  const page = await (await newDevice(browser)).newPage();
  await signIn(page, ADMIN_EMAIL);
  await page.goto("/admin/payments");
  await page.waitForURL("**/admin/mfa");
  await expect(page.getByText("Two-step verification")).toBeVisible();
  await page.context().close();
});

test("owner pays Pro by transfer, the admin approves, the invoice is numbered", async ({ browser }) => {
  owner = await (await newDevice(browser)).newPage();
  await signIn(owner, OWNER.email);
  await owner.goto("/billing");
  await expect(owner.getByTestId("billing-status")).toHaveText("Trial");

  await owner.locator('[data-plan="pro"]').getByRole("button", { name: "Choose" }).click();
  await expect(owner.getByTestId("quote-total")).toContainText("684.00");
  await owner.getByRole("button", { name: "Pay by transfer" }).click();

  const panel = owner.getByTestId("open-payment");
  await expect(panel).toContainText("pos-billing@instapay");
  await panel.getByLabel("Transfer reference").fill(REF);
  await panel.getByLabel("Receipt (photo or PDF)").setInputFiles(receiptFile(REF));
  await panel.getByRole("button", { name: "Send the receipt" }).click();
  await expect(owner.getByTestId("open-payment-status")).toHaveText("Waiting for approval");
  await expectEmail(OWNER.email, "We received your payment receipt");
  await expectEmail(ADMIN_EMAIL, "Payment awaiting review");

  admin = await adminWithMfa(browser);
  await admin.goto("/admin/payments");
  const card = admin.locator("[data-payment]").filter({ hasText: REF });
  await expect(card).toContainText("684.00");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(admin.getByText("Nothing to review")).toBeVisible();

  await owner.reload();
  await expect(owner.getByTestId("billing-status")).toHaveText("Active");
  await expect(owner.getByTestId("current-plan")).toContainText("Pro");
  await owner.getByRole("link", { name: /^INV-\d{4}-\d{6}$/ }).first().click();
  await expect(owner.getByTestId("invoice-number")).toHaveText(/^INV-\d{4}-\d{6}$/);
  await expect(owner.getByTestId("invoice-total")).toContainText("684.00");
  await expect(owner.getByRole("heading", { name: "Tax invoice" })).toBeVisible();
  await expectEmail(OWNER.email, "Your payment was approved");
  expect(sql(`select count(*) from public.audit_log where action = 'platform.payment_approve' and org_id = '${ORG}'`)).not.toBe("0");
});

test("the same transfer reference can't be used again; a rejected payment shows its reason", async () => {
  await owner.goto("/billing");
  await owner.locator('[data-plan="business"]').getByRole("button", { name: "Choose" }).click();
  await expect(owner.getByTestId("quote")).toBeVisible();
  await owner.getByRole("button", { name: "Pay by transfer" }).click();

  const panel = owner.getByTestId("open-payment");
  await panel.getByLabel("Transfer reference").fill(` ${REF.toLowerCase()} `);
  await panel.getByLabel("Receipt (photo or PDF)").setInputFiles(receiptFile(`${REF}-2`));
  await panel.getByRole("button", { name: "Send the receipt" }).click();
  await expect(owner.getByText("This transfer reference was already used.")).toBeVisible();

  await panel.getByLabel("Transfer reference").fill(`${REF}-B`);
  await panel.getByLabel("Receipt (photo or PDF)").setInputFiles(receiptFile(`${REF}-3`));
  await panel.getByRole("button", { name: "Send the receipt" }).click();
  await expect(owner.getByTestId("open-payment-status")).toHaveText("Waiting for approval");

  await admin.goto("/admin/payments");
  const card = admin.locator("[data-payment]").filter({ hasText: `${REF}-B` });
  await card.getByLabel("Reason (sent to the owner)").fill("Amount does not match the transfer");
  await card.getByRole("button", { name: "Reject" }).click();
  await expect(admin.getByText("Nothing to review")).toBeVisible();

  await owner.reload();
  await expect(owner.locator('[data-payment-status="rejected"]').filter({ hasText: "Amount does not match the transfer" }).first()).toBeVisible();
  await expect(owner.getByTestId("current-plan")).toContainText("Pro");
  await expectEmail(OWNER.email, "Your payment was not approved");
});

test("a downgrade over the new plan's limits is refused with what doesn't fit", async () => {
  // Pro, paid for this month; two extra registers make three (Starter allows two).
  sql(`update public.subscriptions set status = 'active', current_period_start = now() - interval '10 days',
         current_period_end = now() + interval '20 days', trial_ends_at = now() - interval '11 days' where org_id = '${ORG}'`);
  sql(`insert into public.registers (org_id, store_id, name, code)
       select '${ORG}', '${STORE}', 'E2E extra ' || c, c from (values ('X1'), ('X2')) v(c)
       on conflict do nothing`);
  sql(`update public.registers set is_active = true where store_id = '${STORE}' and code like 'X%'`);
  const used = Number(sql(`select count(*) from public.registers where org_id = '${ORG}' and is_active`));

  await owner.goto("/billing");
  await owner.locator('[data-plan="starter"]').getByRole("button", { name: "Choose" }).click();
  await expect(owner.getByText("A cheaper plan starts at the end of the paid period.")).toBeVisible();
  await owner.getByRole("button", { name: "Switch at period end" }).click();
  await expect(owner.getByText("Your shop uses more than this plan allows.", { exact: false })).toBeVisible();
  await expect(owner.getByText(`Registers: ${used} in use, the plan allows 2`)).toBeVisible();

  sql(`update public.registers set is_active = false where store_id = '${STORE}' and code like 'X%'`);
  await owner.getByRole("button", { name: "Switch at period end" }).click();
  await expect(owner.getByText(/Switching to Starter \(Monthly\)/)).toBeVisible();
});
