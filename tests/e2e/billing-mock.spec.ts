import { expect, test, type Page } from "@playwright/test";
import { newDevice, OWNER, sql } from "./till";
import { clearMail, CRON_SECRET, expectEmail, mockWebhook, ORG, resetBilling, signIn } from "./billing";

// A full renewal cycle through the mock gateway: trial ending → charge → signed "paid" webhook →
// active with an invoice → renewal due → a failed charge → grace runs out → restricted → paid again,
// with a new period from the payment. The cron route records each step and sends the emails.

test.describe.configure({ mode: "serial" });

let owner: Page;

async function cron(baseURL: string) {
  const res = await fetch(`${baseURL}/api/billing/cron`, { method: "POST", headers: { authorization: `Bearer ${CRON_SECRET}` } });
  expect(res.status).toBe(200);
}

async function payWithMock(baseURL: string, plan: string, type: "paid" | "failed") {
  await owner.goto("/billing");
  await owner.locator(`[data-plan="${plan}"]`).getByRole("button").click();
  await expect(owner.getByTestId("quote")).toBeVisible();
  await owner.getByRole("button", { name: "Pay with the test gateway" }).click();
  await expect(owner.getByTestId("open-payment-status")).toHaveText("Waiting for the gateway to confirm");
  const [id, total] = sql(`select id, total from public.billing_payments where org_id = '${ORG}' and status = 'awaiting_receipt'`).split("|");
  const hook = mockWebhook({ eventId: `evt-${Date.now()}-${type}`, paymentId: id, type, amount: Number(total) });
  const res = await fetch(`${baseURL}/api/billing/webhook/mock`, { method: "POST", headers: hook.headers, body: hook.body });
  return { id, total: Number(total), hook, res };
}

test.beforeAll(async () => {
  resetBilling();
  sql(`update public.platform_settings set providers = '{manual,mock}'`);
  sql(`update public.subscriptions set trial_ends_at = now() + interval '2 days' where org_id = '${ORG}'`);
  sql(`delete from private.billing_notices where org_id = '${ORG}'`);
  await clearMail();
});

test.afterAll(() => resetBilling());

test("mock gateway: trial → paid → renewal due → failed → restricted → paid again", async ({ browser, baseURL }) => {
  const base = baseURL!;
  await cron(base);
  await expectEmail(OWNER.email, "Your trial ends soon");

  owner = await (await newDevice(browser)).newPage();
  await signIn(owner, OWNER.email);

  // First payment: the signed webhook approves it.
  const first = await payWithMock(base, "pro", "paid");
  expect(first.res.status).toBe(200);
  await owner.reload();
  await expect(owner.getByTestId("billing-status")).toHaveText("Active");
  expect(sql(`select count(*) from public.billing_invoices where payment_id = '${first.id}'`)).toBe("1");
  await expectEmail(OWNER.email, "Your payment was approved");

  // The same event again is a no-op; a tampered body is refused.
  const replay = await fetch(`${base}/api/billing/webhook/mock`, { method: "POST", headers: first.hook.headers, body: first.hook.body });
  expect(replay.status).toBe(200);
  expect(((await replay.json()) as { replayed?: boolean }).replayed).toBe(true);
  const tampered = await fetch(`${base}/api/billing/webhook/mock`, {
    method: "POST", headers: first.hook.headers, body: first.hook.body.replace(String(first.total), "1"),
  });
  expect(tampered.status).toBe(401);
  expect(sql(`select count(*) from public.billing_invoices where payment_id = '${first.id}'`)).toBe("1");

  // Five days before the period ends: renewal due.
  sql(`update public.subscriptions set current_period_end = now() + interval '5 days',
         current_period_start = now() + interval '5 days' - interval '1 month' where org_id = '${ORG}'`);
  await cron(base);
  await expectEmail(OWNER.email, "Your subscription renews soon");

  // The renewal charge fails: still due, the payment is rejected.
  const failed = await payWithMock(base, "pro", "failed");
  expect(failed.res.status).toBe(200);
  expect(sql(`select status from public.billing_payments where id = '${failed.id}'`)).toBe("rejected");

  // Grace runs out: restricted, the owner lands on the billing page.
  sql(`update public.subscriptions set current_period_end = now() - interval '8 days',
         current_period_start = now() - interval '8 days' - interval '1 month' where org_id = '${ORG}'`);
  await cron(base);
  await expectEmail(OWNER.email, "Your subscription is paused");
  expect(sql(`select status from public.subscriptions where org_id = '${ORG}'`)).toBe("restricted");
  await owner.goto("/");
  await owner.waitForURL("**/billing");
  await expect(owner.getByText("Your subscription is paused.", { exact: false })).toBeVisible();

  // Paid again: active, and the new period starts from the payment (no days lost while paused).
  const again = await payWithMock(base, "pro", "paid");
  expect(again.res.status).toBe(200);
  await owner.reload();
  await expect(owner.getByTestId("billing-status")).toHaveText("Active");
  expect(sql(`select current_period_end > now() + interval '27 days' from public.subscriptions where org_id = '${ORG}'`)).toBe("t");
  expect(sql(`select count(*) from public.billing_invoices where org_id = '${ORG}'`)).not.toBe("0");
});
