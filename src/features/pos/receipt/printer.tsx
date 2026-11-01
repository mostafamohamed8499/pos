"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReceiptData } from "./receipt-data";
import { CashSlipView, type CashSlipData } from "./cash-slip-view";
import { ReceiptView } from "./receipt-view";
import { ReturnReceiptView, type ReturnReceiptData } from "./return-receipt-view";
import { ShiftReportView, type ShiftReportData } from "./shift-report-view";

/** A sale receipt, a return receipt, an X/Z shift report or a cash in/out slip: all 80 mm. */
export type PrintJob =
  | ReceiptData
  | { kind: "return"; data: ReturnReceiptData }
  | { kind: "shift"; data: ShiftReportData }
  | { kind: "cash"; data: CashSlipData };

export function PrintView({ job }: { job: PrintJob }) {
  if ("kind" in job && job.kind === "return") return <ReturnReceiptView data={job.data} />;
  if ("kind" in job && job.kind === "shift") return <ShiftReportView data={job.data} />;
  if ("kind" in job && job.kind === "cash") return <CashSlipView data={job.data} />;
  return <ReceiptView data={job as ReceiptData} />;
}

/**
 * Anything that can output a receipt. Today: the browser print dialog (80 mm page).
 * An ESC/POS-over-WebUSB printer will implement the same interface (Arabic text has to be
 * sent as a raster image, since thermal printer code pages lack Arabic shaping), and adds
 * openDrawer() for the cash drawer kick (ESC p).
 */
export interface ReceiptPrinter {
  print(job: PrintJob): Promise<void>;
  openDrawer?(): Promise<void>;
}

/**
 * Browser printing: renders the receipt into a print-only portal and opens the print dialog.
 * Returns the printer plus the element to mount once in the page.
 */
export function useBrowserPrinter(): { printer: ReceiptPrinter; element: React.ReactNode } {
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

  const element = job
    ? createPortal(
        <div id="pos-print" aria-hidden>
          <PrintView job={job.data} />
        </div>,
        document.body,
      )
    : null;

  return { printer: { print }, element };
}
