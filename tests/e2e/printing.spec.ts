import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { newDevice, openTill, OWNER, PASSWORD, sell, sql, STORE, unlock } from "./till";

// Hardware: a USB thermal printer through WebUSB (a fake one: it records every byte the till sends
// and can be switched off or run out of paper). Receipts go out as ESC/POS raster images at the
// register's paper width, the drawer is kicked on cash events, and a printer that fails never
// blocks a sale: the receipt waits in the reprint queue.

const WATER = "Mineral water 600 ml"; // 7 EGP

/** navigator.usb for the page: one printer-class device; state in localStorage so it survives reloads. */
async function fakeUsb(context: BrowserContext) {
  await context.addInitScript(() => {
    try {
      localStorage.setItem("pos:autoPrint", "true");
    } catch {}
    const flag = (k: string) => localStorage.getItem(`fakeusb:${k}`) === "1";
    const state = { writes: [] as number[][], lastQuery: 0 };
    (window as unknown as { __usb: typeof state }).__usb = state;
    const device = {
      vendorId: 0x0416,
      productId: 0x5011,
      serialNumber: "XP-TEST-1",
      manufacturerName: "Xprinter",
      productName: "XP-58 (fake)",
      opened: false,
      configuration: {
        interfaces: [
          {
            interfaceNumber: 0,
            alternates: [
              {
                alternateSetting: 0,
                interfaceClass: 7,
                endpoints: [
                  { direction: "out", type: "bulk", endpointNumber: 1 },
                  { direction: "in", type: "bulk", endpointNumber: 2 },
                ],
              },
            ],
          },
        ],
      },
      async open() {
        if (flag("off")) throw new DOMException("gone", "NotFoundError");
        device.opened = true;
      },
      async close() {
        device.opened = false;
      },
      async selectConfiguration() {},
      async claimInterface() {},
      async selectAlternateInterface() {},
      async forget() {
        localStorage.removeItem("fakeusb:granted");
      },
      async transferOut(_endpoint: number, data: Uint8Array) {
        if (flag("off")) throw new DOMException("unplugged", "NetworkError");
        const bytes = Array.from(data);
        if (bytes.length === 3 && bytes[0] === 0x10 && bytes[1] === 0x04) state.lastQuery = bytes[2];
        else state.writes.push(bytes);
        return { status: "ok", bytesWritten: bytes.length };
      },
      async transferIn() {
        const paperOut = flag("paperout") && state.lastQuery === 4;
        return { status: "ok", data: new DataView(Uint8Array.of(paperOut ? 0x72 : 0x12).buffer) };
      },
    };
    const usb = {
      async getDevices() {
        return localStorage.getItem("fakeusb:granted") === "1" && !flag("off") ? [device] : [];
      },
      async requestDevice() {
        localStorage.setItem("fakeusb:granted", "1");
        return device;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(Navigator.prototype, "usb", { configurable: true, get: () => usb });
  });
}

type Sent = { kicks: number[][]; images: number[][] };

/** What the fake printer received since the last call: drawer kicks and receipt images. */
async function sent(page: Page): Promise<Sent> {
  const chunks = await page.evaluate(() => {
    const s = (window as unknown as { __usb: { writes: number[][] } }).__usb;
    const out = s.writes;
    s.writes = [];
    return out;
  });
  // A job is sent in 8 KB USB transfers: a full transfer is continued by the next one.
  const writes: number[][] = [];
  let open = false;
  for (const chunk of chunks) {
    if (open) writes[writes.length - 1].push(...chunk);
    else writes.push([...chunk]);
    open = chunk.length === 8192;
  }
  return {
    kicks: writes.filter((w) => w.length === 7 && w[2] === 0x1b && w[3] === 0x70),
    images: writes.filter((w) => w[2] === 0x1d && w[3] === 0x76),
  };
}

async function printJobs(page: Page): Promise<Array<{ kind: string; label: string; reason: string }>> {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).map((d) => d.name!).find((n) => n.startsWith("pos-"))!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise<Array<{ kind: string; label: string; reason: string }>>((resolve) => {
      const q = db.transaction("printJobs").objectStore("printJobs").getAll();
      q.onsuccess = () => resolve(q.result);
    });
    db.close();
    return rows.map((r) => ({ kind: r.kind, label: r.label, reason: r.reason }));
  });
}

test.beforeEach(() => {
  sql("delete from public.register_devices");
  sql(`update public.shifts set status = 'closed', closed_at = now(), closed_by = opened_by, counted_cash = 0
       where status = 'open' and store_id = '${STORE}'`);
  // The register prints on 58 mm paper, drawer on pin 5 with a 200 ms pulse.
  sql(`update public.registers set print_settings = '{"paper_width":58,"drawer_pin":5,"drawer_pulse_ms":200}' where store_id = '${STORE}'`);
});

test.afterAll(() => {
  sql(`update public.registers set print_settings = '{}' where store_id = '${STORE}'`);
});

test("thermal printing: raster receipt at the register's width, drawer kick, reprint queue when the printer fails", async ({ browser }) => {
  const context = await newDevice(browser);
  await fakeUsb(context);
  const page = await context.newPage();
  await openTill(page, OWNER);

  // No printer chosen yet: browser printing.
  const indicator = page.getByRole("button", { name: "Printer" });
  await expect(indicator).toHaveAttribute("data-printer-state", "browser");
  await indicator.click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Connect a USB printer" }).click();
  await expect(sheet.getByText("Xprinter XP-58 (fake)")).toBeVisible();
  await expect(sheet.getByText("58 mm")).toBeVisible();

  // The test page: an image 48 bytes wide (384 dots = 58 mm) with dots in it, then a cut.
  await sheet.getByRole("button", { name: "Print a test page" }).click();
  await expect.poll(async () => (await sent(page)).images.length).toBe(1);
  await page.keyboard.press("Escape");
  await expect(indicator).toHaveAttribute("data-printer-state", "connected");

  // A cash sale: the drawer opens (pin 5 → m=1, 200 ms → 100), then the receipt prints with no dialog.
  const first = await sell(page, WATER);
  await expect.poll(async () => (await printJobs(page)).length).toBe(0);
  let out = await sent(page);
  expect(out.kicks).toEqual([[0x1b, 0x40, 0x1b, 0x70, 1, 100, 250]]);
  expect(out.images).toHaveLength(1);
  const image = out.images[0];
  expect(image.slice(0, 8).slice(0, 6)).toEqual([0x1b, 0x40, 0x1d, 0x76, 0x30, 0]);
  expect(image[6]).toBe(48);
  expect(image.slice(-4)).toEqual([0x1d, 0x56, 0x42, 0]);
  // Text was really drawn: a good share of the image is neither blank nor solid.
  const inked = image.slice(10, -4).filter((b) => b !== 0).length;
  expect(inked).toBeGreaterThan(500);
  expect(first).toMatch(/MAADI-R1-\d{6}/);

  // No-sale: logged, and the drawer is kicked.
  await page.getByRole("button", { name: "Drawer" }).click();
  await page.getByRole("menuitem", { name: "Open drawer (no sale)" }).click();
  await expect(page.getByText("Drawer opened (recorded).")).toBeVisible();
  out = await sent(page);
  expect(out.kicks).toHaveLength(1);
  expect(out.images).toHaveLength(0);

  // Opening the close-shift dialog and cancelling must not open the drawer (it would be an unlogged open).
  await page.getByRole("button", { name: "Drawer" }).click();
  await page.getByRole("menuitem", { name: "End shift" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  expect((await sent(page)).kicks).toHaveLength(0);

  // The printer is switched off: the sale still completes, with a clear warning and a queued receipt.
  await page.evaluate(() => localStorage.setItem("fakeusb:off", "1"));
  const second = await sell(page, WATER);
  expect(second).not.toBe(first);
  await expect(page.getByText(`Not printed: ${second}`)).toBeVisible();
  await expect(page.getByText(/The sale is saved/)).toBeVisible();
  await expect.poll(() => printJobs(page)).toEqual([{ kind: "sale", label: second, reason: "not_connected" }]);
  await expect(indicator).toHaveAttribute("data-printer-state", "off");
  await expect(indicator).toContainText("1");

  // Out of paper: the same, and the till says why.
  await page.evaluate(() => {
    localStorage.removeItem("fakeusb:off");
    localStorage.setItem("fakeusb:paperout", "1");
  });
  await indicator.click();
  await sheet.getByRole("button", { name: "Reconnect" }).click();
  await expect(sheet.getByText("Printer ready")).toBeVisible();
  await page.keyboard.press("Escape");
  const third = await sell(page, WATER);
  await expect.poll(async () => (await printJobs(page)).map((j) => j.reason).sort()).toEqual(["not_connected", "paper_out"]);
  await expect(page.getByText(`Not printed: ${third}`)).toBeVisible();
  await expect(page.getByText(/out of paper/)).toBeVisible();

  // Paper loaded: both receipts print from the queue, without opening the drawer again.
  await page.evaluate(() => localStorage.removeItem("fakeusb:paperout"));
  await sent(page);
  await indicator.click();
  await expect(sheet.getByText("Not printed (2)")).toBeVisible();
  await sheet.getByRole("button", { name: "Print all" }).click();
  await expect(sheet.getByText("Everything was printed.")).toBeVisible();
  out = await sent(page);
  expect(out.images).toHaveLength(2);
  expect(out.kicks).toHaveLength(0);
  expect(await printJobs(page)).toEqual([]);
  await page.keyboard.press("Escape");

  // All three sales reached the server, and the no-sale is on record.
  await expect
    .poll(() => sql(`select count(*) from public.orders where receipt_number in ('${first}', '${second}', '${third}')`), { timeout: 60_000 })
    .toBe("3");
  await expect.poll(() => sql(`select count(*) from public.pos_events where kind = 'no_sale' and store_id = '${STORE}'
                                and created_at > now() - interval '10 minutes'`), { timeout: 60_000 }).not.toBe("0");

  // After a reload the printer comes back by itself (no prompt).
  await page.reload();
  await unlock(page, OWNER);
  await expect(page.getByRole("button", { name: "Printer" })).toHaveAttribute("data-printer-state", "connected");
  await context.close();
});

test("an owner sets a register's printer settings in the back office", async ({ browser }) => {
  const context = await browser.newContext();
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: "http://localhost:3100" }]);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto("/settings/registers");
  await expect(page.getByText("Receipt printer and cash drawer")).toBeVisible();

  // Saved as 58 mm / pin 5 / 200 ms by the setup above: the form shows it.
  await expect(page.getByLabel("Pulse (ms)")).toHaveValue("200");
  await page.getByLabel("Paper width").click();
  await page.getByRole("option", { name: /80 mm/ }).click();
  await page.getByLabel("Receipt copies").click();
  await page.getByRole("option", { name: "2" }).click();
  await page.getByLabel("Pulse (ms)").fill("20");
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.getByLabel("Pulse (ms)").fill("120");
  await page.getByLabel("Receipt footer").fill("See you soon");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/Printer settings saved/)).toBeVisible();
  const saved = JSON.parse(sql(`select print_settings from public.registers where store_id = '${STORE}' and code = 'R1'`));
  expect(saved).toMatchObject({ paper_width: 80, copies: 2, drawer_pin: 5, drawer_pulse_ms: 120, footer: "See you soon", auto_cut: true });
  await context.close();
});
