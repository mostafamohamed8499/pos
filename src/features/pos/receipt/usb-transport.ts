import { isStatusByte, printerProblem, statusQuery, type PrinterProblem } from "@/lib/escpos";

// A USB receipt printer through WebUSB (Chrome / Edge on Windows, Android, macOS, Linux).
// The device is chosen once by the user (browser permission prompt); after that the browser
// hands it back without a prompt on every load and when it is plugged in again.

export type PrintFailure =
  /** A printer was chosen for this register but isn't reachable (off, unplugged, taken by another program). */
  | "not_connected"
  | "disconnected"
  /** The printer stopped taking data (usually out of paper or the cover is open). */
  | "timeout"
  | "paper_out"
  | "cover_open"
  | "error"
  /** The receipt image could not be drawn. */
  | "render";

export class PrintError extends Error {
  constructor(public reason: PrintFailure) {
    super(reason);
    this.name = "PrintError";
  }
}

/** What the print manager needs from a printer connection (a fake one in tests). */
export interface PrinterTransport {
  /** A printer has been chosen for this register (connected or not). */
  readonly selected: boolean;
  readonly connected: boolean;
  write(data: Uint8Array): Promise<void>;
  /** null = ready, "unknown" = this printer doesn't report status. */
  status(): Promise<PrinterProblem | null | "unknown">;
}

type Remembered = { vendorId: number; productId: number; serialNumber: string | null; name: string };

const CHUNK = 8192;
const WRITE_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 400;
const OPEN_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 2000;
const PRINTER_CLASS = 7;

function timeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function webUsbSupported() {
  return typeof navigator !== "undefined" && "usb" in navigator;
}

export class UsbPrinter implements PrinterTransport {
  private device: USBDevice | null = null;
  private outEndpoint = 0;
  private inEndpoint: number | null = null;
  private opened = false;
  /** Set to false for the session once a status query goes unanswered (many clones never answer). */
  private statusWorks = true;
  private listeners = new Set<() => void>();
  private opening: Promise<void> | null = null;
  private remembered: Remembered | null;

  constructor(private storageKey: string) {
    this.remembered = this.load();
  }

  get selected() {
    return this.remembered !== null;
  }
  get connected() {
    return this.opened;
  }
  get name() {
    return this.remembered?.name ?? null;
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private changed() {
    this.listeners.forEach((fn) => fn());
  }

  private load(): Remembered | null {
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      return raw ? (JSON.parse(raw) as Remembered) : null;
    } catch {
      return null;
    }
  }
  private save(value: Remembered | null) {
    this.remembered = value;
    try {
      if (value) window.localStorage.setItem(this.storageKey, JSON.stringify(value));
      else window.localStorage.removeItem(this.storageKey);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  }

  private matches(d: USBDevice) {
    const r = this.remembered;
    return !!r && d.vendorId === r.vendorId && d.productId === r.productId && (r.serialNumber === null || (d.serialNumber ?? null) === r.serialNumber);
  }

  /** Follows plug / unplug, and reconnects to the remembered printer without a prompt. */
  start(): () => void {
    if (!webUsbSupported()) return () => {};
    const onConnect = (e: USBConnectionEvent) => {
      if (!this.opened && this.matches(e.device)) void this.open(e.device).catch(() => {});
    };
    const onDisconnect = (e: USBConnectionEvent) => {
      if (this.device === e.device) {
        this.opened = false;
        this.device = null;
        this.changed();
      }
    };
    navigator.usb.addEventListener("connect", onConnect);
    navigator.usb.addEventListener("disconnect", onDisconnect);
    void this.reconnect();
    return () => {
      navigator.usb.removeEventListener("connect", onConnect);
      navigator.usb.removeEventListener("disconnect", onDisconnect);
    };
  }

  /** Opens the remembered printer if the browser still holds its permission. */
  async reconnect(): Promise<boolean> {
    if (!webUsbSupported() || !this.remembered) return false;
    if (this.opened) return true;
    try {
      const device = (await navigator.usb.getDevices()).find((d) => this.matches(d));
      if (!device) return false;
      await this.open(device);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The browser's device picker (needs a click). `anyDevice`: list every USB device, for printers
   * that don't announce themselves as printers.
   */
  async choose(anyDevice = false): Promise<"connected" | "cancelled" | "failed"> {
    if (!webUsbSupported()) return "failed";
    let device: USBDevice;
    try {
      device = await navigator.usb.requestDevice({ filters: anyDevice ? [] : [{ classCode: PRINTER_CLASS }] });
    } catch {
      return "cancelled";
    }
    await this.close();
    this.save({
      vendorId: device.vendorId,
      productId: device.productId,
      serialNumber: device.serialNumber || null,
      name: [device.manufacturerName, device.productName].filter(Boolean).join(" ") || "USB",
    });
    try {
      await this.open(device);
      return "connected";
    } catch {
      this.changed();
      return "failed";
    }
  }

  /** Stops using the printer on this register (printing goes back to the browser dialog). */
  async forget() {
    const device = this.device;
    await this.close();
    this.save(null);
    try {
      await device?.forget?.();
    } catch {
      // Older browsers: the permission stays, the till just doesn't use it.
    }
    this.changed();
  }

  /** One open at a time: a second attempt (boot reconnect + the first print, a replug) waits for the first. */
  private open(device: USBDevice): Promise<void> {
    if (!this.opening) {
      this.opening = this.doOpen(device).finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private async doOpen(device: USBDevice) {
    if (this.opened && this.device === device) return;
    if ((await timeout(device.open(), OPEN_TIMEOUT_MS)) === "timeout") throw new PrintError("not_connected");
    if (device.configuration === null && (await timeout(device.selectConfiguration(1), OPEN_TIMEOUT_MS)) === "timeout") {
      throw new PrintError("not_connected");
    }
    // The first interface with a bulk OUT endpoint, printer-class interfaces first.
    const candidates = (device.configuration?.interfaces ?? []).flatMap((iface) =>
      iface.alternates.map((alt) => ({ iface, alt, out: alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk") })),
    );
    candidates.sort((a, b) => Number(b.alt.interfaceClass === PRINTER_CLASS) - Number(a.alt.interfaceClass === PRINTER_CLASS));
    const pick = candidates.find((c) => c.out);
    if (!pick || !pick.out) {
      await device.close().catch(() => {});
      throw new PrintError("not_connected");
    }
    try {
      // On Windows a claim against the wrong driver can hang instead of failing.
      if ((await timeout(device.claimInterface(pick.iface.interfaceNumber), OPEN_TIMEOUT_MS)) === "timeout") throw new PrintError("not_connected");
      if (pick.iface.alternates.length > 1) await device.selectAlternateInterface(pick.iface.interfaceNumber, pick.alt.alternateSetting);
    } catch (e) {
      // Usually another driver holds the interface (Windows' own printer driver: see docs/hardware.md).
      await device.close().catch(() => {});
      throw e;
    }
    this.device = device;
    this.outEndpoint = pick.out.endpointNumber;
    this.inEndpoint = pick.alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk")?.endpointNumber ?? null;
    this.statusWorks = true;
    this.opened = true;
    this.changed();
  }

  private async close() {
    const device = this.device;
    this.device = null;
    this.opened = false;
    try {
      // Bounded: a close can wait on transfers a frozen printer never finishes.
      if (device) await timeout(device.close(), CLOSE_TIMEOUT_MS);
    } catch {
      // Already gone.
    }
  }

  /** Stops talking to the printer (the choice is kept): when the till leaves this register. */
  async release() {
    await this.close();
  }

  private async drop() {
    await this.close();
    this.changed();
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.opened && !(await this.reconnect())) throw new PrintError("not_connected");
    const device = this.device!;
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      // A copy: transferOut needs a plain ArrayBuffer-backed view of exactly this chunk.
      const chunk = data.slice(offset, offset + CHUNK);
      let result: USBOutTransferResult | "timeout";
      try {
        result = await timeout(device.transferOut(this.outEndpoint, chunk), WRITE_TIMEOUT_MS);
      } catch {
        await this.drop();
        throw new PrintError("disconnected");
      }
      if (result === "timeout") {
        // The printer stopped reading (no paper, cover open, or frozen). Start clean next time.
        await this.drop();
        throw new PrintError("timeout");
      }
      if (result.status !== "ok") {
        await this.drop();
        throw new PrintError("error");
      }
    }
  }

  private async ask(n: 2 | 4): Promise<number | null> {
    const device = this.device;
    if (!device || this.inEndpoint === null) return null;
    // Bounded too: a printer whose buffer is full never takes the query.
    if ((await timeout(device.transferOut(this.outEndpoint, new Uint8Array(statusQuery(n))), STATUS_TIMEOUT_MS)) === "timeout") {
      this.statusWorks = false;
      return null;
    }
    const answer = await timeout(device.transferIn(this.inEndpoint, 8), STATUS_TIMEOUT_MS);
    if (answer === "timeout") {
      // The read is still pending and would swallow a later answer: stop asking this printer.
      this.statusWorks = false;
      return null;
    }
    const view = answer.data;
    for (let i = 0; view && i < view.byteLength; i++) if (isStatusByte(view.getUint8(i))) return view.getUint8(i);
    return null;
  }

  async status(): Promise<PrinterProblem | null | "unknown"> {
    if (!this.opened || this.inEndpoint === null || !this.statusWorks) return "unknown";
    try {
      const offline = await this.ask(2);
      if (offline === null) return "unknown";
      const paper = await this.ask(4);
      return printerProblem(offline, paper);
    } catch {
      return "unknown";
    }
  }
}
