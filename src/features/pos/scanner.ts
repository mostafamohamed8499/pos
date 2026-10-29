"use client";

import { useEffect, useRef } from "react";

// Keyboard-wedge barcode scanners type a code very fast and end with Enter. A burst of
// printable keys with short gaps, ended by Enter, is treated as a scan wherever focus is.

export type ScanDetectorOptions = { minLength?: number; maxGapMs?: number };

export function createScanDetector({ minLength = 6, maxGapMs = 35 }: ScanDetectorOptions = {}) {
  let buffer = "";
  let last = -Infinity;
  return {
    /** Feed every keydown. Returns the scanned code on the Enter that ends a scan, else null. */
    push(key: string, time: number): string | null {
      const gap = time - last;
      last = time;
      if (key === "Enter") {
        const code = buffer;
        buffer = "";
        return code.length >= minLength && gap <= maxGapMs * 3 ? code : null;
      }
      if (key.length !== 1) {
        buffer = "";
        return null;
      }
      buffer = gap <= maxGapMs ? buffer + key : key;
      return null;
    },
    reset() {
      buffer = "";
      last = -Infinity;
    },
  };
}

function isEditable(el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

/** Removes a scanned code that a scanner typed into a focused field (React-safe). */
function stripFromField(el: HTMLInputElement | HTMLTextAreaElement, code: string) {
  if (!el.value.endsWith(code)) return;
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, el.value.slice(0, -code.length));
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Calls onScan for every scan anywhere on the page while enabled. */
export function useBarcodeScanner(onScan: (code: string) => void, enabled: boolean) {
  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
  });

  useEffect(() => {
    if (!enabled) return;
    const detector = createScanDetector();
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const code = detector.push(e.key, e.timeStamp);
      if (code === null) return;
      e.preventDefault();
      e.stopPropagation();
      if (isEditable(e.target)) stripFromField(e.target, code);
      onScanRef.current(code);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [enabled]);
}
