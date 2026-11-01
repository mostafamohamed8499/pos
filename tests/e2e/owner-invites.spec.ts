import { expect, test, type Page } from "@playwright/test";
import { newDevice, OWNER, sql } from "./till";

// An invitation makes no account when sent: the invitee opens the emailed link (read from Mailpit)
// and their account is created only on accept. An owner removes a co-owner only with their PIN;
// the co-owner gets an email; the primary owner can't be touched.

const ORG = "d1000000-0000-4000-8000-000000000001";
const PASSWORD = "Demo-1234"; // local seed only
const MAILPIT = "http://127.0.0.1:54324/api/v1";

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  sql(`update public.subscriptions set plan_id = (select id from public.plans where code = 'pro') where org_id = '${ORG}'`);
});

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
}

/** The newest message to an address, as Mailpit has it. */
async function lastEmail(to: string): Promise<{ Subject: string; HTML: string }> {
  let id: string | undefined;
  await expect
    .poll(async () => {
      const res = await fetch(`${MAILPIT}/search?query=${encodeURIComponent(`to:"${to}"`)}`);
      id = ((await res.json()) as { messages: Array<{ ID: string }> }).messages[0]?.ID;
      return id;
    }, { timeout: 30_000 })
    .toBeTruthy();
  return (await (await fetch(`${MAILPIT}/message/${id}`)).json()) as { Subject: string; HTML: string };
}

test("an invitation makes no account until the invitee accepts from the emailed link", async ({ browser, baseURL }) => {
  const email = `invitee-${Date.now()}@demo.test`;
  const owner = await (await newDevice(browser)).newPage();
  await signIn(owner, OWNER.email);
  await owner.goto("/staff");
  await owner.getByRole("button", { name: "Invite by email" }).click();
  const dialog = owner.getByRole("dialog");
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(dialog.getByText("Invitation sent")).toBeVisible();
  const copied = await dialog.getByLabel("Invitation link").inputValue();
  expect(copied).not.toContain("v=");
  expect(sql(`select count(*) from auth.users where email = '${email}'`)).toBe("0");

  const mail = await lastEmail(email);
  expect(mail.Subject).toContain("Invitation to join");
  const link = new URL(mail.HTML.match(/href="([^"]+\/invite\/[^"]+)"/)![1].replace(/&amp;/g, "&"));
  expect(link.searchParams.get("v")).toBeTruthy();

  const invitee = await (await newDevice(browser)).newPage();
  // The copied link alone (no email secret) can't create the account.
  await invitee.goto(new URL(copied).pathname);
  await expect(invitee.getByText(`open this invitation from the email sent to ${email}`)).toBeVisible();

  await invitee.goto(`${baseURL}${link.pathname}${link.search}`);
  await invitee.getByLabel("Your name").fill("Invited Manager");
  await invitee.getByLabel("Choose your password").fill("Invitee-Pass-2026");
  await invitee.getByRole("button", { name: "Create my account and join" }).click();
  await invitee.waitForURL((u) => u.pathname === "/");
  expect(
    sql(`select m.role || ' ' || m.login from public.org_members m join auth.users u on u.id = m.user_id where u.email = '${email}'`),
  ).toBe("manager email");
  expect(sql(`select count(*) from auth.users where email = '${email}'`)).toBe("1");
});

test("an owner removes a co-owner only with their PIN; the co-owner is emailed", async ({ browser }) => {
  const coEmail = `co-owner-${Date.now()}@demo.test`;
  const userId = sql(`insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at)
    values (gen_random_uuid(), '${coEmail}', 'authenticated', 'authenticated', '{}', '{"full_name":"Co Owner E2E"}', now())
    returning id`).split("\n")[0];
  sql(`insert into public.org_members (org_id, user_id, role) values ('${ORG}', '${userId}', 'owner')`);

  const owner = await (await newDevice(browser)).newPage();
  await signIn(owner, OWNER.email);
  await owner.goto("/staff");
  await expect(owner.getByRole("row", { name: new RegExp(OWNER.name) })).toContainText("Primary owner");

  const row = owner.getByRole("row", { name: /Co Owner E2E/ });
  await row.getByRole("button", { name: "Deactivate" }).click();
  const alert = owner.getByRole("alertdialog");
  await alert.getByLabel("Your PIN").fill("111111");
  await alert.getByRole("button", { name: "Deactivate" }).click();
  await expect(alert.getByText("Wrong PIN.")).toBeVisible();
  await alert.getByLabel("Your PIN").fill(OWNER.pin);
  await alert.getByRole("button", { name: "Deactivate" }).click();
  await expect(row).toContainText("Deactivated");

  const mail = await lastEmail(coEmail);
  expect(mail.Subject).toContain("Your access to");
  expect(mail.HTML).toContain(OWNER.name);
  expect(
    sql(`select string_agg(action, ',' order by id) from public.audit_log where entity_id =
         (select id from public.org_members where user_id = '${userId}') and action like 'owner.%'`),
  ).toBe("owner.change_refused,owner.deactivate");
});
