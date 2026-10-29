import { describe, expect, it } from "vitest";
import { emptyCart, type Cart } from "@/features/pos/cart/cart-reducer";
import { createTillStore, type StorageLike } from "@/features/pos/parked";
import { BUSY_AFTER_MS, holdRegisterLock, registerLockName, type LockManagerLike, type TabLockState } from "@/features/pos/register-lock";
import type { PosVariant } from "@/features/pos/types";

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const water = { variantId: "v1", sellBy: "unit", unitPrice: 700, taxRateBp: 0 } as PosVariant;
const mona = { id: "user-mona", memberId: "member-mona", name: "Mona" };
const omar = { id: "user-omar", memberId: "member-omar", name: "Omar" };
const withLine = (c: Cart): Cart => ({ ...c, lines: [{ key: "l1", variant: water, quantity: 2, discount: null, scale: null }] });

describe("shared till: carts belong to the signed-in user", () => {
  it("keeps one open cart per user on a register", () => {
    const storage = memoryStorage();
    const till = createTillStore(storage, "reg-1");
    till.saveCart(withLine(emptyCart("cart-mona", "t0", mona)));
    expect(till.loadCart(mona.id)?.clientUuid).toBe("cart-mona");
    expect(till.loadCart(omar.id)).toBeNull();
    expect(createTillStore(storage, "reg-2").loadCart(mona.id)).toBeNull();
  });

  it("parks another user's open cart under its owner when the next cashier signs in", () => {
    const storage = memoryStorage();
    const till = createTillStore(storage, "reg-1");
    till.saveCart(withLine(emptyCart("cart-mona", "t0", mona)));
    const held = till.parkOtherUsersCarts(omar.id, "t1");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ clientUuid: "cart-mona", owner: mona, parkedAt: "t1" });
    expect(till.loadCart(mona.id)).toBeNull(); // no longer open: Omar starts empty, Mona resumes from held
    expect(till.loadParked()).toHaveLength(1);
  });

  it("does not park empty carts, the user's own cart, or the same cart twice", () => {
    const storage = memoryStorage();
    const till = createTillStore(storage, "reg-1");
    till.saveCart(withLine(emptyCart("cart-mona", "t0", mona)));
    till.saveCart(withLine(emptyCart("cart-omar", "t0", omar)));
    till.saveParked([{ ...withLine(emptyCart("cart-mona", "t0", mona)), parkedAt: "t0" }]);
    const held = till.parkOtherUsersCarts(omar.id, "t1");
    expect(held.map((c) => c.clientUuid)).toEqual(["cart-mona"]);
    expect(till.loadCart(omar.id)?.clientUuid).toBe("cart-omar");
  });

  it("saving an empty cart clears the user's slot", () => {
    const storage = memoryStorage();
    const till = createTillStore(storage, "reg-1");
    till.saveCart(withLine(emptyCart("cart-mona", "t0", mona)));
    till.saveCart(emptyCart("cart-2", "t1", mona));
    expect(storage.data.size).toBe(0);
  });

  it("survives broken storage", () => {
    const till = createTillStore(null, "reg-1");
    till.saveCart(withLine(emptyCart("c", "t0", mona)));
    expect(till.loadCart(mona.id)).toBeNull();
    expect(till.parkOtherUsersCarts(omar.id, "t1")).toEqual([]);
  });
});

/** Minimal Web Locks: exclusive locks, a FIFO queue, ifAvailable, signal and steal. */
function fakeLocks(): LockManagerLike {
  type Holder = { abort: (e: Error) => void };
  const holders = new Map<string, Holder>();
  const queues = new Map<string, Array<() => void>>();
  const grant = (name: string, callback: (lock: unknown) => Promise<void> | void) =>
    new Promise((resolve, reject) => {
      const holder: Holder = { abort: reject };
      holders.set(name, holder);
      Promise.resolve(callback({ name }))
        .then(resolve, reject)
        .finally(() => {
          if (holders.get(name) !== holder) return;
          holders.delete(name);
          queues.get(name)?.shift()?.();
        });
    });
  return {
    request(name, options, callback) {
      if (options.steal) {
        holders.get(name)?.abort(new DOMException("stolen", "AbortError"));
        holders.delete(name);
        return grant(name, callback);
      }
      if (!holders.has(name)) return grant(name, callback);
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise((resolve, reject) => {
        const waiter = () => grant(name, callback).then(resolve, reject);
        queues.set(name, [...(queues.get(name) ?? []), waiter]);
        options.signal?.addEventListener("abort", () => {
          queues.set(name, (queues.get(name) ?? []).filter((w) => w !== waiter));
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("one active POS tab per register", () => {
  it("the first tab sells, a second tab is told the register is busy", async () => {
    const locks = fakeLocks();
    const a: TabLockState[] = [];
    const b: TabLockState[] = [];
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => a.push(s) });
    await tick();
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => b.push(s) });
    await wait(BUSY_AFTER_MS + 50);
    expect(a).toEqual(["active"]);
    expect(b).toEqual(["busy"]);
  });

  it("a busy tab becomes active by itself when the other tab closes", async () => {
    const locks = fakeLocks();
    const b: TabLockState[] = [];
    const releaseA = holdRegisterLock(locks, "reg-1", { steal: false, onState: () => {} });
    await tick();
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => b.push(s) });
    await wait(BUSY_AFTER_MS + 50);
    releaseA();
    await wait(10);
    expect(b).toEqual(["busy", "active"]);
  });

  it("a quick remount of the same tab never flashes the busy screen", async () => {
    const locks = fakeLocks();
    const states: TabLockState[] = [];
    const first = holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => states.push(s) });
    await tick();
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => states.push(s) });
    first(); // e.g. React strict mode: cleanup runs while the next effect is already asking
    await wait(BUSY_AFTER_MS + 50);
    expect(states).toEqual(["active", "active"]);
  });

  it("'use here instead' takes the register over and the first tab stops", async () => {
    const locks = fakeLocks();
    const a: TabLockState[] = [];
    const b: TabLockState[] = [];
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => a.push(s) });
    await tick();
    holdRegisterLock(locks, "reg-1", { steal: true, onState: (s) => b.push(s) });
    await tick();
    expect(b).toEqual(["active"]);
    expect(a).toEqual(["active", "lost"]);
  });

  it("another register is not affected, and releasing frees the lock", async () => {
    const locks = fakeLocks();
    const states: TabLockState[] = [];
    const release = holdRegisterLock(locks, "reg-1", { steal: false, onState: () => {} });
    await tick();
    holdRegisterLock(locks, "reg-2", { steal: false, onState: (s) => states.push(s) });
    release();
    await tick();
    holdRegisterLock(locks, "reg-1", { steal: false, onState: (s) => states.push(s) });
    await tick();
    expect(states).toEqual(["active", "active"]);
    expect(registerLockName("reg-1")).toBe("pos-register:reg-1");
  });
});
