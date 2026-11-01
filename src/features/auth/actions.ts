"use server";

import { redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { createClient } from "@/lib/supabase/server";
import { fieldErrorsFrom, textValues, type FormState } from "@/lib/form-state";
import { loginSchema, signupSchema } from "./schemas";

/** Where to go after signing in: a same-site path only (an invitation link), else home. */
function nextPath(formData: FormData, fallback: string): string {
  const next = formData.get("next");
  return typeof next === "string" && /^\/(?!\/)[\w\-/.]*$/.test(next) ? next : fallback;
}

export async function signIn(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = textValues(formData, ["email"]);
  const parsed = loginSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { fieldErrors: fieldErrorsFrom(parsed.error), values };

  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error) {
    return { error: error.code === "invalid_credentials" ? "invalidCredentials" : "unexpected", values };
  }

  redirect(nextPath(formData, "/"));
}

export async function signUp(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = textValues(formData, ["fullName", "email"]);
  const parsed = signupSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { fieldErrors: fieldErrorsFrom(parsed.error), values };

  // Never derive the redirect from request headers (Origin can be forged).
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email: parsed.data.email,
    password: parsed.data.password,
    options: {
      emailRedirectTo: `${siteUrl}/auth/confirm?next=${nextPath(formData, "/onboarding")}`,
      data: { full_name: parsed.data.fullName, locale: await getLocale() },
    },
  });

  if (error) {
    return { error: error.code === "user_already_exists" ? "emailTaken" : "unexpected", values };
  }

  // Email confirmation enabled: no session yet, ask the user to check their inbox.
  if (!data.session) return { notice: "checkEmail" };

  redirect(nextPath(formData, "/onboarding"));
}

export async function signOut() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/login");
}
