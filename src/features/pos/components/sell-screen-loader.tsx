"use client";

import dynamic from "next/dynamic";
import type { PosContext } from "../types";

// The sell screen keeps its cart and held orders in this device's storage, so it renders in
// the browser only: no server HTML to hydrate against a different cart.
const SellScreen = dynamic(() => import("./sell-screen").then((m) => m.SellScreen), {
  ssr: false,
  loading: () => <div className="flex h-dvh items-center justify-center text-muted-foreground" aria-busy />,
});

export function SellScreenLoader({ pos }: { pos: PosContext }) {
  return <SellScreen pos={pos} />;
}
