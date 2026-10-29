import "server-only";
import { cookies } from "next/headers";
import type { AppContext } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

/** Device-local choice of register (one per browser). */
export const POS_REGISTER_COOKIE = "pos_register";

/** The device's register, if the user may sell on it (everything else comes from the till's own sync). */
export async function loadRegister(ctx: AppContext): Promise<{ id: string; name: string } | null> {
  const registerId = (await cookies()).get(POS_REGISTER_COOKIE)?.value;
  if (!registerId) return null;
  const supabase = await createClient();
  const { data: register } = await supabase
    .from("registers")
    .select("id, name, is_active, store:stores!inner(id, org_id, is_active)")
    .eq("id", registerId)
    .maybeSingle();
  if (
    !register?.is_active ||
    !register.store.is_active ||
    register.store.org_id !== ctx.org.id ||
    !ctx.stores.some((s) => s.id === register.store.id)
  ) {
    return null;
  }
  return { id: register.id, name: register.name };
}

/** Active registers of the branches the user can access, grouped for the setup screen. */
export async function listRegisters(ctx: AppContext) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("registers")
    .select("id, name, code, store_id")
    .in(
      "store_id",
      ctx.stores.map((s) => s.id),
    )
    .eq("is_active", true)
    .order("code");
  if (error) throw error;
  return ctx.stores.map((store) => ({
    ...store,
    registers: data.filter((r) => r.store_id === store.id).map((r) => ({ id: r.id, name: r.name, code: r.code })),
  }));
}
