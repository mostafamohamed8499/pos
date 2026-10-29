"use client";

import type { Cart } from "./cart/cart-reducer";

// Phase 3 storage of a register's carts, read once by offline/migrate-local-storage.ts (Phase 4
// keeps carts in the till's database). Device-local storage for a register's carts. The open cart belongs to the signed-in user
// (one key per user), so the next cashier on a shared till starts empty. Held orders are
// shared by the register and keep their owner and client_uuid: resuming one can never
// create a second sale, and resuming someone else's needs a manager PIN (sell screen).
// Storage can be unavailable (private mode, quota); the sell screen works without it.

const VERSION = 2;
const autoPrintKey = "pos:autoPrint";

/** A held order: a cart plus when it was parked. Its `owner` is who parked it. */
export type ParkedCart = Cart & { parkedAt: string };

/** The subset of Web Storage the till uses (tests pass an in-memory one). */
export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function isCart(value: unknown): value is Cart {
  const c = value as Cart | null;
  return !!c && typeof c.clientUuid === "string" && Array.isArray(c.lines) && typeof c.owner?.id === "string";
}

export function createTillStore(storage: StorageLike | null, registerId: string) {
  const cartPrefix = `pos:v${VERSION}:cart:${registerId}:`;
  const parkedKey = `pos:v${VERSION}:parked:${registerId}`;

  function read<T>(key: string): T | null {
    try {
      const raw = storage?.getItem(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  function write(key: string, value: unknown) {
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify(value));
    } catch {
      // Storage full or blocked: carts are best-effort on this device.
    }
  }

  function loadParked(): ParkedCart[] {
    const list = read<unknown[]>(parkedKey);
    return Array.isArray(list) ? list.filter((c): c is ParkedCart => isCart(c)) : [];
  }

  function saveParked(carts: ParkedCart[]) {
    write(parkedKey, carts.length ? carts : null);
  }

  return {
    /** The user's own open cart on this register, if any. */
    loadCart(userId: string): Cart | null {
      const c = read<unknown>(cartPrefix + userId);
      return isCart(c) && c.owner.id === userId ? c : null;
    },

    saveCart(cart: Cart) {
      write(cartPrefix + cart.owner.id, cart.lines.length || cart.customer || cart.note ? cart : null);
    },

    clearCart(userId: string) {
      write(cartPrefix + userId, null);
    },

    loadParked,
    saveParked,

    /**
     * Open carts other users left on this register (signed out, switched user, session
     * expired) are parked under their owner. Returns the updated held list.
     */
    parkOtherUsersCarts(userId: string, now: string): ParkedCart[] {
      let parked = loadParked();
      const keys: string[] = [];
      try {
        for (let i = 0; i < (storage?.length ?? 0); i++) {
          const key = storage!.key(i);
          if (key?.startsWith(cartPrefix) && key !== cartPrefix + userId) keys.push(key);
        }
      } catch {
        return parked;
      }
      for (const key of keys) {
        const c = read<unknown>(key);
        if (isCart(c) && c.lines.length > 0 && !parked.some((p) => p.clientUuid === c.clientUuid)) {
          parked = [{ ...c, parkedAt: now }, ...parked];
        }
        write(key, null);
      }
      if (keys.length) saveParked(parked);
      return parked;
    },
  };
}

export type TillStore = ReturnType<typeof createTillStore>;

export function browserStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadAutoPrint(): boolean {
  try {
    const raw = window.localStorage.getItem(autoPrintKey);
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

export function saveAutoPrint(value: boolean) {
  try {
    window.localStorage.setItem(autoPrintKey, String(value));
  } catch {
    // ignore
  }
}
