# Hardware & real printing: ESC/POS over WebUSB, raster Arabic, cash drawer

## Context

The till prints through the browser print dialog only (`useBrowserPrinter`, `src/features/pos/receipt/printer.tsx`), on a fixed 80 mm page. There is no drawer kick (`openDrawer?` is declared but nothing implements it), no printer settings, and a failed print is invisible. Shops need a USB thermal printer that prints Arabic correctly without a dialog, opens the cash drawer, and never holds up a sale.

Decisions already taken with you:
- Printer settings live **in the database**, per register, edited by owners/managers in the back office, pulled by the till.
- The drawer opens on **every cash event**: cash sales, cash refunds, exchanges that give cash back, pay-in / pay-out / expense, and no-sale.

Branch: `hardware-printing`, cut from an up-to-date `main`. Approved 2026-11-11.

## Design

### 1. One document model for every printout
Today four React views each hold their own layout. A raster renderer would duplicate all of it, so content is built once:

- `receipt/doc.ts`: `PrintDoc = Block[]` with blocks `text` (align, size, bold, ltr flag), `row` (start/end text), `rule`, `space`, `image` (logo), `barcode` (Code 128, reusing `src/lib/code128.ts`), `signature`.
- `receipt/build-doc.ts`: pure `buildDoc(job, t, locale, settings)` for the existing `PrintJob` kinds (sale, return, X/Z report, cash slip) plus a new `test` kind. It uses the existing formatters (`formatEgp`, `formatQuantity`, `formatDateTime`), so digits stay Western.
- `receipt/doc-view.tsx`: renders a `PrintDoc` as HTML at 72 mm or 48 mm. The four existing views become thin wrappers over it, so the receipt dialog preview and the browser-print fallback show exactly what the printer prints. `handover.spec.ts` asserts on `#pos-print` text, which keeps working.

### 2. Raster rendering (Arabic)
- `receipt/raster.ts`: draws a `PrintDoc` on a canvas **576 px wide for 80 mm, 384 px for 58 mm** (203 dpi). Canvas `fillText` does Arabic shaping and bidi natively; `ctx.direction` follows the locale. It waits for `document.fonts.load()` of IBM Plex Sans Arabic first (the font file is under `/_next/static`, already cached by the service worker, so it works offline). Long names wrap by `measureText`.
- Output is a 1-bit bitmap (luminance threshold, MSB first). The logo is thresholded once at upload, not at print time.

### 3. ESC/POS encoder (pure, unit-tested)
`src/lib/escpos.ts`: `ESC @`, raster in bands with `GS v 0` (bands of at most 128 rows so cheap printers' buffers don't overflow), feed, partial cut `GS V 66`, drawer kick `ESC p m t1 t2` (pin 2 or 5, pulse from settings), and status queries `DLE EOT 2/4`. No dependencies.

### 4. WebUSB transport
`receipt/usb-transport.ts` (types from `@types/w3c-web-usb`, dev dependency):
- `requestDevice` with the printer class filter (7), plus a "show all USB devices" option for clones that report a vendor class. It finds the interface with a bulk OUT endpoint, claims it, and writes in chunks with a **timeout per chunk** (a printer out of paper stops reading and would otherwise hang forever).
- On load it reconnects silently through `navigator.usb.getDevices()` and follows `connect` / `disconnect` events. The chosen device is remembered per register in `localStorage`.
- Status: if the printer has a bulk IN endpoint and answers `DLE EOT`, paper-out / cover-open / offline are detected before and after a job. Printers that don't answer are treated as "status unknown" and rely on the timeout.

### 5. Print manager, reprint queue, warnings
`receipt/print-manager.tsx` replaces the two separate `useBrowserPrinter` instances (`sell-app.tsx:49`, `sell-screen.tsx:134`) with one provider and one `ReceiptPrinter`:
- Mode per device: `usb` when a printer is connected, else `browser` (today's behaviour, with 58/80 mm width).
- Jobs run one at a time, off the sale path. Every call site already does `void printer.print(...)` after the sale is in the outbox; that order is kept, and nothing in `completeSale` awaits the printer.
- A job that fails (no device, unplugged, timeout, paper out, cover open) goes to a new Dexie table `printJobs` (db version 5: job, label, copies, reason, created time) and the cashier gets a lasting toast naming the reason, plus a badge on a new printer button in the top bar.
- The printer sheet (top bar) shows status, connect / disconnect, test page, and the queue with **Print again**, **Print with the browser** and **Dismiss**. Printing a queued job is not a `reprint` event, since it never printed. Queued jobs are kept 7 days.
- Copies apply to sale and return receipts; reports and slips print once.

### 6. Cash drawer
- `openDrawer()` sends the kick as its own small transfer, before the receipt raster, and independent of the auto-print toggle.
- Triggers: a sale with a cash tender, a return or exchange that pays cash back, a cash movement, and no-sale. Also when a shift is opened. (Review change: not when a close count starts or on a handover count, because those dialogs can be cancelled and the drawer would open with no record. The cashier uses the key or a logged no-sale.)
- No-sale: the event is logged **first**, then the kick is sent (today a throwing kick would skip the log, `sell-screen.tsx:338`). If the kick fails the event still stands and the cashier is told to use the key. (Built without the planned `detail.drawer` field: the event is signed and queued before the kick's result is known.) "Test drawer" in the printer sheet goes through the same logged no-sale flow.
- In browser mode there is no kick; the toast says so.

### 7. Per-register settings (database)
Migration `…0029_print_settings` (never editing an applied one):
- `registers.print_settings jsonb not null default '{}'`, checked by `private.valid_print_settings`: `paper_width` 58|80, `auto_cut`, `copies` 1–3, `drawer` {`enabled`, `pin` 2|5, `pulse_ms` 50–500}, `show_logo`, `logo` (1-bit PNG data URL, at most 32 KB), `footer` (overrides the branch's `receipt_footer` when set, at most 300 chars).
- `set_register_print_settings(p_register_id, p_settings)`: owner, or manager with that branch; validated; audited through the existing `audit_row_change` on `registers`.
- `pos_sync_pull` v5 wraps v4 and adds `print_settings` to the `register` object; `pull.ts`, `transport.ts` and `RegisterConfig` (`offline/db.ts`) carry it. The logo travels inside the settings, so it works offline with no storage bucket or new policy.
- UI: a "Printer" card per register on `/settings/registers` (width, cut, copies, drawer pin and pulse, logo upload with a monochrome preview, footer). Server Action with zod, `requireEditor()`, translation keys in `ar.json` and `en.json`.
- The test page is printed on the till (printer sheet), where the printer is: ruler for the width, Arabic and English sample, logo, barcode, cut.
- Then `pnpm db:reset && pnpm test:db && pnpm db:types`.

### 8. Docs
- `docs/hardware.md` in Arabic for shop owners: supported printers (ESC/POS USB, 58/80 mm, Xprinter-style; drawer on the RJ11 port), Chrome/Edge requirement, setup per OS, connecting, settings, test page, troubleshooting, and the browser-print fallback.
- `CLAUDE.md`: new "Hardware & printing" section, schema row for `…0029`, roadmap line; `graphify update .` after code changes.

## Risks to know before testing
- **Windows driver.** Chrome's WebUSB can only claim a device bound to WinUSB. Windows binds USB printers to its own print driver, so the usual fix is replacing the driver with Zadig, after which the printer no longer appears as a Windows printer. `docs/hardware.md` will cover this; the fallback is the Windows driver plus browser print. Confirmed against Chrome's "Build a device for WebUSB" guide; the Windows test on real hardware is still the real check.
- **Status varies by printer.** Clones that don't answer `DLE EOT` can't report paper-out; a receipt cut short by the roll ending may then count as printed. The cashier can reprint it from the receipts list (logged as a reprint).
- **No WebUSB in Safari or Firefox**: those stay on browser print.

## Tests
- Vitest: `escpos.test.ts` (golden bytes: banding, cut, drawer pulse, status parsing), `print-doc.test.ts` (each job kind, 58 vs 80, footer override, Western digits), print manager with a fake transport on fake-indexeddb (failure queues the job, retry removes it, drawer kick ordering, copies).
- pgTAP `21_print_settings.test.sql`: validation, owner / manager of the branch allowed, cashier, device, other org and other-branch manager refused, pull returns the settings; written to fail before the migration.
- Playwright `printing.spec.ts` with a fake `navigator.usb` injected by `addInitScript`: a cash sale sends kick + raster + cut; with the fake printer failing the sale still completes, the warning and badge show, and "Print again" drains the queue; no-sale is logged and kicks.
- Merge gate from `CLAUDE.md` in full: servers stopped, `pnpm build`, `pnpm db:reset`, full `pnpm test:e2e`, plus `pnpm typecheck && pnpm lint && pnpm test && pnpm test:db`, a browser run-through, and an independent review pass before merging to `main`.

## Manual test checklist (real printer + drawer)
Setup
1. Chrome, printer on USB, drawer cable in the printer's RJ11 port. On Windows follow the driver step in `docs/hardware.md`.
2. `/settings/registers`: set width, auto-cut on, copies 1, drawer enabled (pin 2, default pulse), upload a logo, set a footer.
3. `/sell` → printer button → Connect → pick the printer. Status shows connected.

Printing
4. Test page: ruler reaches both edges without clipping, Arabic letters are joined and right-to-left, logo and barcode print, paper is cut.
5. Cash sale with a weight item and a long Arabic name: receipt prints with no dialog, totals match the screen, drawer opens.
6. Scan the printed receipt barcode in the return dialog: it finds the sale.
7. Card-only sale: prints, drawer stays shut.
8. Copies 2: two receipts. Auto-cut off: no cut.
9. Switch the UI to English and print one receipt.
10. Return with a cash refund, an exchange, a pay-out with its slip, an X report and a Z report: each prints; the cash ones open the drawer.
11. If you have a 58 mm printer: set width 58, repeat steps 4 and 5.

Drawer
12. No-sale: drawer opens, and the event appears on `/loss-prevention`.
13. If the drawer doesn't open, try pin 5, then a longer pulse.

Failures (the sale must always complete)
14. Printer switched off, make a sale: sale completes at once, warning appears, badge shows 1. Switch on → Print again → it prints and the badge clears.
15. Unplug the USB cable mid-shift, sell, replug: reconnects without a prompt; print the queued receipt.
16. Remove the paper (or open the cover), sell: sale completes, warning names the cause if your printer reports status; reload paper and print from the queue.
17. Let the roll run out in the middle of a receipt and note what the till reports.
18. Go offline (Wi-Fi off) and sell: prints as normal.
19. Reload the page: the printer reconnects by itself and queued jobs are still listed.
20. Disconnect the printer in the sheet: printing falls back to the browser dialog at the configured width.

Platforms
21. Repeat steps 3–5 and 14 on each of Windows, Android (OTG cable) and macOS that you plan to support.
