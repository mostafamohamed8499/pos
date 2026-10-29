"use client";

import type { PosDb } from "./db";
import { getMeta, setMeta } from "./db";
import { migrateLocalStorage } from "./migrate-local-storage";
import { pullAll } from "./pull";
import type { Transport } from "./transport";

// Opening the till: claim the register for this device, pull what changed, and say whether it
// can sell. Online it always talks to the server first; offline it sells from what it has.

export type BootResult =
  | { status: "ready"; offline: boolean }
  | { status: "needsOnline" }
  | { status: "inUse"; lastSeenAt: string | null; pendingCount: number }
  | { status: "unavailable" };

export async function bootTill(
  db: PosDb,
  transport: Transport,
  ctx: { registerId: string; deviceId: string; force?: boolean },
): Promise<BootResult> {
  const hasConfig = !!(await db.config.get("register"));
  const claim = await transport.claim(ctx.registerId, ctx.deviceId, ctx.force ?? false);

  if (!claim.ok) {
    if (claim.kind === "permanent") return { status: "unavailable" };
    // No answer (offline) or an expired session: sell from what this device has.
    return hasConfig ? { status: "ready", offline: true } : { status: "needsOnline" };
  }
  if (!claim.data.ok) {
    // Another device holds the register: the approver keys enrolled here are revoked on the server.
    await db.tillKeys.clear();
    return { status: "inUse", lastSeenAt: claim.data.last_seen_at ?? null, pendingCount: claim.data.pending_count ?? 0 };
  }

  // This device owns the register's numbering from here: continue after the server's last number.
  await db.transaction("rw", [db.counter, db.meta], async () => {
    const counter = await db.counter.get("seq");
    const next = (claim.data.last_seq ?? 0) + 1;
    if (!counter || counter.nextSeq < next) await db.counter.put({ key: "seq", nextSeq: next });
    await setMeta(db, "claimedBy", ctx.deviceId);
  });

  const pulled = await pullAll(db, transport, ctx.registerId);
  if (!pulled.ok && !hasConfig) return { status: "needsOnline" };

  if (!(await getMeta<boolean>(db, "migratedLocalStorage"))) {
    await migrateLocalStorage(db, ctx.registerId);
    await setMeta(db, "migratedLocalStorage", true);
  }
  return { status: "ready", offline: !pulled.ok };
}

/** Asks the browser not to evict the till's data under storage pressure. */
export async function requestPersistence(db: PosDb): Promise<boolean> {
  try {
    const granted = (await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()) || false;
    await setMeta(db, "persisted", granted);
    return granted;
  } catch {
    return false;
  }
}
