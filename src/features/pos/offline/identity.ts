"use client";

import { devicePepper, type MemberRow, type PinThrottleRow, type PosDb } from "./db";
import { DROP_KEY_AFTER, lockAfterFailure, sign, unlockMemberKey } from "./keys";

// Who is selling. By default the signed-in user (their sales need no proof). Another member
// unlocks the till with their PIN: their key is kept in memory for this page only, and every
// sale, approval or held-order change they make is signed with it. Approvers unlock the same
// way for one approval, and their key isn't kept.

export type UnlockResult =
  | { ok: true; key: CryptoKey; keyId: string }
  | { ok: false; reason: "wrong_pin" | "locked" | "blocked" | "no_key"; lockedUntil?: number };

const unlocked = new Map<string, { key: CryptoKey; keyId: string }>();

export function unlockedKey(memberId: string) {
  return unlocked.get(memberId) ?? null;
}

export function forgetKeys() {
  unlocked.clear();
}

/** A key the member just made (set their PIN on this till): usable at once, before the next pull. */
export function rememberKey(memberId: string, key: CryptoKey, keyId: string) {
  unlocked.set(memberId, { key, keyId });
}

/** Checks a member's PIN against their wrapped key, with the local throttle. */
export async function verifyPin(
  db: PosDb,
  member: MemberRow,
  pin: string,
  { keep = false, now = Date.now() }: { keep?: boolean; now?: number } = {},
): Promise<UnlockResult> {
  if (!member.wrapped || !member.keyId) return { ok: false, reason: "no_key" };
  const throttle: PinThrottleRow = (await db.pinThrottle.get(member.memberId)) ?? {
    memberId: member.memberId,
    failures: 0,
    lockedUntil: null,
  };
  if (throttle.blockedKeyId === member.keyId) return { ok: false, reason: "blocked" };
  if (throttle.lockedUntil && throttle.lockedUntil > now) return { ok: false, reason: "locked", lockedUntil: throttle.lockedUntil };

  const bind = member.wrapped.bound ? await devicePepper(db) : null;
  const key = /^\d{4,6}$/.test(pin) ? await unlockMemberKey(member.wrapped, pin, bind) : null;
  if (!key) {
    const failures = throttle.failures + 1;
    const lockedUntil = lockAfterFailure(failures, now) ?? throttle.lockedUntil;
    await db.pinThrottle.put({
      memberId: member.memberId,
      failures,
      lockedUntil,
      blockedKeyId: failures >= DROP_KEY_AFTER ? member.keyId : throttle.blockedKeyId,
    });
    if (failures >= DROP_KEY_AFTER) return { ok: false, reason: "blocked" };
    return lockedUntil && lockedUntil > now ? { ok: false, reason: "locked", lockedUntil } : { ok: false, reason: "wrong_pin" };
  }
  await db.pinThrottle.put({ memberId: member.memberId, failures: 0, lockedUntil: null });
  if (keep) unlocked.set(member.memberId, { key, keyId: member.keyId });
  return { ok: true, key, keyId: member.keyId };
}

/**
 * Who made a request, signed whenever the member's key is unlocked, so it stays theirs even if
 * another session syncs it. Only the signed-in user may go unsigned (a member without a key yet).
 */
export async function actingFields(
  memberId: string,
  sessionMemberId: string | null,
  message: string,
): Promise<Record<string, string>> {
  const unlockedMember = unlocked.get(memberId);
  if (!unlockedMember) {
    if (memberId !== sessionMemberId) throw new Error("locked");
    return { acting_member_id: memberId };
  }
  return {
    acting_member_id: memberId,
    acting_key_id: unlockedMember.keyId,
    member_proof: await sign(unlockedMember.key, message),
  };
}
