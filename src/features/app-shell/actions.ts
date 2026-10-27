"use server";

import { cookies } from "next/headers";
import { ACTIVE_STORE_COOKIE, requireAppContext } from "@/lib/auth";

export async function setActiveStore(storeId: string) {
  const ctx = await requireAppContext();
  // Only branches the user can actually see (RLS-filtered list).
  if (!ctx.stores.some((s) => s.id === storeId)) return;
  (await cookies()).set(ACTIVE_STORE_COOKIE, storeId, {
    path: "/",
    sameSite: "lax",
    httpOnly: true,
    maxAge: 60 * 60 * 24 * 365,
  });
}
