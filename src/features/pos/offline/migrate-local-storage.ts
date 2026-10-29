"use client";

import type { Cart } from "../cart/cart-reducer";
import { browserStorage, createTillStore } from "../parked";
import type { PosDb } from "./db";

// One-time move of a Phase 3 till's carts (localStorage) into the till's database. Open carts
// stay their owner's. Held carts go to this till's held list as they were (never on the server:
// a Phase 3 hold was device-only); the same owner / manager-approval rules apply on resume.

type LegacyCart = Omit<Cart, "approval" | "owner"> & { owner: { id: string; name: string | null }; approvalId?: unknown };

export async function migrateLocalStorage(db: PosDb, registerId: string, storage = browserStorage()) {
  if (!storage) return;
  const till = createTillStore(storage, registerId);
  const members = await db.members.toArray();
  const memberOf = (userId: string) => members.find((m) => m.userId === userId) ?? null;
  const upgrade = (c: LegacyCart): Cart | null => {
    const m = memberOf(c.owner.id);
    if (!m) return null;
    const { approvalId: _approvalId, ...rest } = c;
    void _approvalId;
    return { ...rest, owner: { id: c.owner.id, memberId: m.memberId, name: c.owner.name }, approval: null };
  };

  const open: Cart[] = [];
  for (const m of members) {
    const legacy = till.loadCart(m.userId) as unknown as LegacyCart | null;
    const cart = legacy && upgrade(legacy);
    if (cart && cart.lines.length) open.push(cart);
  }
  const parked = (till.loadParked() as unknown as Array<LegacyCart & { parkedAt: string }>).flatMap((c) => {
    const cart = upgrade(c);
    return cart ? [{ cart, parkedAt: c.parkedAt }] : [];
  });

  await db.transaction("rw", [db.carts, db.held], async () => {
    for (const cart of open) await db.carts.put({ memberId: cart.owner.memberId, cart });
    for (const { cart, parkedAt } of parked) {
      if (await db.held.get(cart.clientUuid)) continue;
      await db.held.put({ cartUuid: cart.clientUuid, cart, ownerMemberId: cart.owner.memberId, status: "held", version: 0, parkedAt });
    }
  });

  // Local storage is cleared only after the database has everything.
  till.saveParked([]);
  for (const m of members) till.clearCart(m.userId);
}
