import "server-only";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";

// Reads an invitation by its link for the invitation page and the accept actions (service role:
// the holder of a link may be signed out). Not a Server Action: never callable from the browser.

export type InvitationLookup = {
  status: "pending" | "accepted" | "revoked" | "expired" | "invalid";
  org_name?: string;
  role?: "owner" | "manager";
  email?: string;
  has_account?: boolean;
  verified?: boolean;
};

export const tokenSchema = z.string().min(20).max(100);

/** The invitation behind a link, for whoever holds it (verified: the emailed secret matches). */
export async function lookupInvitation(token: string, verify: string | null): Promise<InvitationLookup> {
  if (!tokenSchema.safeParse(token).success) return { status: "invalid" };
  const { data } = await createAdminClient().rpc("invitation_lookup", { p_token: token, p_verify: verify ?? "" });
  return (data as InvitationLookup | null) ?? { status: "invalid" };
}

