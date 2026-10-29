"use client";

import { useEffect, useState } from "react";

// One active sell screen per register on a device. Two tabs selling on the same register would
// overwrite each other's cart and held orders in localStorage, so a tab holds a Web Lock named
// after the register while it sells. A second tab finds the lock taken and offers to take over:
// it steals the lock, and the first tab's hold is aborted, so it stops selling at once.
// Browsers without Web Locks (very old ones) are not guarded.

export type TabLockState = "checking" | "active" | "busy" | "lost";

/** The part of navigator.locks the lock uses (tests pass a fake). */
export type LockManagerLike = {
  request(
    name: string,
    options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<unknown>;
};

export const registerLockName = (registerId: string) => `pos-register:${registerId}`;

/** How long a tab waits for the lock before telling the cashier another tab has it. */
export const BUSY_AFTER_MS = 400;

/**
 * Tries to hold the register's lock (or steals it). Reports "active" while held, "busy" when
 * another tab holds it, "lost" when another tab took it over. A busy tab stays queued, so it
 * becomes active by itself when the other tab closes (and a quick remount of the same tab,
 * which releases a moment later, never shows as busy). Returns a release function.
 */
export function holdRegisterLock(
  locks: LockManagerLike,
  registerId: string,
  { steal, onState }: { steal: boolean; onState: (state: TabLockState) => void },
): () => void {
  const name = registerLockName(registerId);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const queue = new AbortController();
  let released = false;
  let active = false;
  let busyTimer: ReturnType<typeof setTimeout> | undefined;

  const hold = async () => {
    if (released) return;
    active = true;
    clearTimeout(busyTimer);
    onState("active");
    await held;
  };
  // A stolen lock rejects the holder's request with an AbortError; so does our own release.
  const onAbort = () => {
    if (!released) onState("lost");
  };

  locks
    .request(name, steal ? { steal: true } : { ifAvailable: true }, async (lock) => {
      if (lock) return hold();
      if (released) return;
      busyTimer = setTimeout(() => !released && !active && onState("busy"), BUSY_AFTER_MS);
      locks.request(name, { signal: queue.signal }, hold).catch(onAbort);
    })
    .catch(onAbort);

  return () => {
    released = true;
    clearTimeout(busyTimer);
    queue.abort();
    release();
  };
}

function browserLocks(): LockManagerLike | null {
  return typeof navigator !== "undefined" && "locks" in navigator ? (navigator.locks as LockManagerLike) : null;
}

export function useRegisterLock(registerId: string) {
  const [state, setState] = useState<TabLockState>(() => (browserLocks() ? "checking" : "active"));
  const [request, setRequest] = useState({ steal: false, attempt: 0 });

  useEffect(() => {
    const locks = browserLocks();
    if (!locks) return;
    return holdRegisterLock(locks, registerId, { steal: request.steal, onState: setState });
  }, [registerId, request]);

  return {
    state,
    takeOver: () => {
      setState("checking");
      setRequest((r) => ({ steal: true, attempt: r.attempt + 1 }));
    },
  };
}
