"use client";

import { useEffect, useState } from "react";
import { liveQuery } from "dexie";
import type { PosDb } from "./db";
import type { SyncEngine, SyncState } from "./sync-engine";

/** A Dexie query that re-runs when the tables it read change. `initial` until the first answer. */
export function useLive<T>(query: () => Promise<T>, deps: unknown[], initial: T): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => {
    const sub = liveQuery(query).subscribe({ next: setValue, error: () => {} });
    return () => sub.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return value;
}

export function useSyncState(engine: SyncEngine | null): SyncState | null {
  const [state, setState] = useState<SyncState | null>(engine?.state ?? null);
  useEffect(() => engine?.subscribe(setState), [engine]);
  return state;
}

export type OutboxCounts = { pending: number; failed: number };

export function useOutboxCounts(db: PosDb): OutboxCounts {
  return useLive(
    async () => ({
      pending: await db.outbox.where("status").anyOf("pending", "syncing").count(),
      failed: await db.outbox.where("status").equals("failed").count(),
    }),
    [db],
    { pending: 0, failed: 0 },
  );
}

/** navigator.onLine, kept current (only a hint: the sync engine's last contact is the truth). */
export function useNavigatorOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}
