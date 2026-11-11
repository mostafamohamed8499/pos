"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

const TILL_PAGES = ["/sell", "/sell/setup"];

// Registers /sw.js (production, or development with NEXT_PUBLIC_SW_DEV=1 for offline testing),
// then hands it the build assets this page already loaded, so the till also boots offline when
// the first visit happened before the worker took control.
export function ServiceWorkerRegistration() {
  const pathname = usePathname();
  useEffect(() => {
    const enabled = process.env.NODE_ENV === "production" || process.env.NEXT_PUBLIC_SW_DEV === "1";
    if (!enabled || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(async () => {
        const ready = await navigator.serviceWorker.ready;
        const urls = [
          ...performance.getEntriesByType("resource").map((e) => e.name),
          ...[...document.querySelectorAll<HTMLScriptElement>("script[src]")].map((s) => s.src),
          ...[...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet], link[rel=preload], link[rel=modulepreload]")].map((l) => l.href),
        ];
        ready.active?.postMessage({ type: "cache-urls", urls: [...new Set(urls)] });
        // Reached by an in-app navigation (after pairing or sign-in): the worker never saw this document.
        if (TILL_PAGES.includes(pathname)) ready.active?.postMessage({ type: "cache-page", path: pathname });
      })
      .catch(() => {
        // Never break the app over the worker.
      });
  }, [pathname]);

  return null;
}
