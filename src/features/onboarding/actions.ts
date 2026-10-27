"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { ACTIVE_ORG_COOKIE, getSessionUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { fieldErrorsFrom, textValues, type FormState } from "@/lib/form-state";
import { onboardingSchema } from "./schemas";

export async function createOrganization(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = textValues(formData, ["orgName", "storeName", "storePhone", "storeAddress"]);
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const parsed = onboardingSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { fieldErrors: fieldErrorsFrom(parsed.error), values };

  // One atomic RPC: org + owner membership + store + register + 14-day trial.
  const supabase = await createClient();
  const { data: orgId, error } = await supabase.rpc("create_organization", {
    p_org_name: parsed.data.orgName,
    p_store_name: parsed.data.storeName,
    p_store_phone: parsed.data.storePhone || undefined,
    p_store_address: parsed.data.storeAddress || undefined,
    p_locale: await getLocale(),
  });

  if (error) {
    if (error.hint === "already_has_organization") redirect("/");
    return { error: "unexpected", values };
  }

  (await cookies()).set(ACTIVE_ORG_COOKIE, orgId, { path: "/", sameSite: "lax", httpOnly: true });
  redirect("/");
}
