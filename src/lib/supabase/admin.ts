import "server-only";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

// Service-role client: bypasses RLS. Used only to create inert auth accounts (PIN-only staff and
// paired tills: synthetic email, random password nobody keeps) and to redeem pairing codes, whose
// rules live in security-definer RPCs. Never imported by client code, never given user input as SQL.
export function createAdminClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  return createSupabaseClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** A random password for an account nobody signs in to with a password (base64url, 48 bytes). */
export function randomPassword(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url");
}

/** An inert account: synthetic address on a reserved domain, so it can never receive mail. */
export async function createInertAccount(kind: "staff" | "device", createdBy: string | null, fullName: string) {
  const admin = createAdminClient();
  const password = randomPassword();
  const { data, error } = await admin.auth.admin.createUser({
    email: `${kind}-${crypto.randomUUID()}@${kind}.invalid`,
    password,
    email_confirm: true,
    app_metadata: { kind, ...(createdBy ? { created_by: createdBy } : {}) },
    user_metadata: { full_name: fullName },
  });
  if (error || !data.user) throw error ?? new Error("createUser failed");
  return { userId: data.user.id, email: data.user.email!, password };
}

export async function deleteAccount(userId: string) {
  const { error } = await createAdminClient().auth.admin.deleteUser(userId);
  // An inert account left behind can't sign in and belongs to no organization; log it for cleanup.
  if (error) console.error("inert account not deleted", userId, error.message);
}
