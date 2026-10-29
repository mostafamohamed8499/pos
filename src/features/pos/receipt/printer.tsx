"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReceiptData } from "./receipt-data";
import { ReceiptView } from "./receipt-view";

/**
 * Anything that can output a receipt. Today: the browser print dialog (80 mm page).
 * An ESC/POS-over-WebUSB printer will implement the same interface (Arabic text has to be
 * sent as a raster image, since thermal printer code pages lack Arabic shaping), and adds
 * openDrawer() for the cash drawer kick (ESC p).
 */
export interface ReceiptPrinter {
  print(receipt: ReceiptData): Promise<void>;
  openDrawer?(): Promise<void>;
}

/**
 * Browser printing: renders the receipt into a print-only portal and opens the print dialog.
 * Returns the printer plus the element to mount once in the page.
 */
export function useBrowserPrinter(): { printer: ReceiptPrinter; element: React.ReactNode } {
  const [job, setJob] = useState<{ data: ReceiptData; done: () => void } | null>(null);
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
    (data: ReceiptData) =>
      new Promise<void>((resolve) => {
        jobRef.current?.done();
        setJob({ data, done: resolve });
      }),
    [],
  );

  const element = job
    ? createPortal(
        <div id="pos-print" aria-hidden>
          <ReceiptView data={job.data} />
        </div>,
        document.body,
      )
    : null;

  return { printer: { print }, element };
}
