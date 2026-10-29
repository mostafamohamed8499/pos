"use client";

import dynamic from "next/dynamic";
import type { TillSession } from "./sell-app";

// The till works from this device's database (offline-first), so it renders in the browser
// only: no server HTML to hydrate against a different cart.
// It is also guarded so only one tab sells on a register at a time (till-guard).
const TillGuard = dynamic(() => import("./till-guard").then((m) => m.TillGuard), {
  ssr: false,
  loading: () => <div className="flex h-dvh items-center justify-center text-muted-foreground" aria-busy />,
});

export function SellScreenLoader(props: { registerId: string; registerName: string; session: TillSession }) {
  return <TillGuard {...props} />;
}
