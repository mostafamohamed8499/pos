"use client";

import type { Cart } from "./cart/cart-reducer";

// Device-local storage for the current cart and parked carts, per register. Parked carts
// keep their client_uuid, so resuming and paying one can never create a second sale.
// Storage can be unavailable (private mode, quota); the sell screen works without it.

const VERSION = 1;
const currentKey = (registerId: string) => `pos:v${VERSION}:cart:${registerId}`;
const parkedKey = (registerId: string) => `pos:v${VERSION}:parked:${registerId}`;
const autoPrintKey = "pos:autoPrint";

function read<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: parking is best-effort on this device.
  }
}

function isCart(value: unknown): value is Cart {
  const c = value as Cart | null;
  return !!c && typeof c.clientUuid === "string" && Array.isArray(c.lines);
}

export function loadCurrentCart(registerId: string): Cart | null {
  const c = read<unknown>(currentKey(registerId));
  return isCart(c) ? c : null;
}

export function saveCurrentCart(registerId: string, cart: Cart) {
  write(currentKey(registerId), cart.lines.length || cart.customer || cart.note ? cart : null);
}

export function loadParked(registerId: string): Cart[] {
  const list = read<unknown[]>(parkedKey(registerId));
  return Array.isArray(list) ? list.filter(isCart) : [];
}

export function saveParked(registerId: string, carts: Cart[]) {
  write(parkedKey(registerId), carts.length ? carts : null);
}

export function loadAutoPrint(): boolean {
  return read<boolean>(autoPrintKey) ?? true;
}

export function saveAutoPrint(value: boolean) {
  write(autoPrintKey, value);
}
