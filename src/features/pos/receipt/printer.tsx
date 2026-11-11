"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";
import { DEFAULT_PRINT_SETTINGS, type PrintSettings } from "@/lib/print-settings";
import type { PosDb } from "../offline/db";
import { buildDoc, type PosT } from "./build-doc";
import type { PrintJob } from "./doc";
import { PrintSettingsContext, PrintView } from "./doc-view";
import { PrintManager, type PrintEvent } from "./print-manager";
import { rasterize } from "./raster";
import { UsbPrinter, webUsbSupported } from "./usb-transport";

export type { PrintJob } from "./doc";
export type { ReceiptPrinter } from "./print-manager";

/**
 * Browser printing: renders the job into a print-only portal and opens the print dialog.
 * The fallback when no USB printer is chosen for the register (and for Safari / Firefox).
 */
function useBrowserPrint(): { print: (job: PrintJob) => Promise<void>; job: PrintJob | null } {
  const [job, setJob] = useState<{ data: PrintJob; done: () => void } | null>(null);
  const jobRef = useRef(job);
  useEffect(() => {
    jobRef.current = job;
  });

  useEffect(() => {
    if (!job) return;
    const finish = () => {
      job.done();
      setJob(null);
    };
    window.addEventListener("afterprint", finish, { once: true });
    // Let the portal paint before the (blocking) print dialog opens.
    const frame = requestAnimationFrame(() => window.print());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", finish);
    };
  }, [job]);

  const print = useCallback(
    (data: PrintJob) =>
      new Promise<void>((resolve) => {
        jobRef.current?.done();
        setJob({ data, done: resolve });
      }),
    [],
  );
  return { print, job: job?.data ?? null };
}

/** The till's printing: the manager everything prints through, the USB printer, and what to mount. */
export type Printing = {
  manager: PrintManager;
  usb: UsbPrinter;
  /** This browser can talk to USB printers (Chrome / Edge). */
  supported: boolean;
  settings: PrintSettings;
};

export function usePrinting({ db, registerId, settings }: { db: PosDb; registerId: string; settings: PrintSettings }): {
  printing: Printing;
  element: React.ReactNode;
} {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  const browser = useBrowserPrint();

  const usb = useMemo(() => new UsbPrinter(`pos:printer:${registerId}`), [registerId]);
  // The manager lives as long as the register; what changes (settings, language) is swapped in below.
  const manager = useMemo(
    () =>
      new PrintManager({
        db,
        transport: usb,
        settings: () => DEFAULT_PRINT_SETTINGS,
        rasterize: () => Promise.reject(new Error("not ready")),
        browserPrint: () => Promise.resolve(),
      }),
    [db, usb],
  );
  const browserPrint = browser.print;
  useEffect(() => {
    const onEvent = (e: PrintEvent) => {
      if (e.type === "print_failed") {
        // Stays until dismissed: the sale is done, but the customer has no receipt yet.
        toast.warning(t("printer.failedTitle", { label: e.label || "—" }), {
          id: "print-failed",
          description: `${t(`printer.reasons.${e.reason}`)} ${t(e.kind === "sale" ? "printer.failedHintSale" : "printer.failedHint", { count: formatNumber(e.queued, locale) })}`,
          duration: Infinity,
          closeButton: true,
        });
      } else if (e.type === "drawer_failed") {
        toast.warning(t("printer.drawerFailed"), { id: "drawer-failed", description: t(`printer.reasons.${e.reason}`), duration: 15_000 });
      } else {
        toast.dismiss("print-failed");
      }
    };
    manager.configure({
      settings: () => settings,
      rasterize: (job) => rasterize(buildDoc(job, t as unknown as PosT, locale, settings)),
      browserPrint,
      onEvent,
    });
  }, [manager, t, locale, settings, browserPrint]);

  useEffect(() => {
    void manager.prune();
    const stop = usb.start();
    return () => {
      stop();
      // Leaving the register: let go of the printer so the next till session can claim it.
      void usb.release();
    };
  }, [manager, usb]);

  const printing = useMemo(() => ({ manager, usb, supported: webUsbSupported(), settings }), [manager, usb, settings]);
  const element = (
    <PrintSettingsContext.Provider value={settings}>
      {browser.job
        ? createPortal(
            <div id="pos-print" aria-hidden style={{ width: `${settings.paperWidth}mm` }}>
              <PrintView job={browser.job} />
            </div>,
            document.body,
          )
        : null}
    </PrintSettingsContext.Provider>
  );
  return { printing, element };
}

/** Re-renders when the USB printer connects, disconnects or is chosen / forgotten. */
export function useUsbState(usb: UsbPrinter) {
  const snapshot = useCallback(() => `${usb.selected}|${usb.connected}|${usb.name ?? ""}`, [usb]);
  useSyncExternalStore(
    useCallback((fn) => usb.subscribe(fn), [usb]),
    snapshot,
    () => "",
  );
  return { selected: usb.selected, connected: usb.connected, name: usb.name };
}
