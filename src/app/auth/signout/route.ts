import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Ends the session of a user whose access was removed (requireAppContext sends them here), then
// says why on the login page. Anyone still a member is left signed in: a link must never sign out
// a till that holds unsynced sales (members sign out with SignOutButton, which checks).
export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const { data: removed } = await supabase.rpc("my_access_removed");
  if (removed) await supabase.auth.signOut();
  return NextResponse.redirect(`${request.nextUrl.origin}${removed ? "/login?error=deactivated" : "/"}`);
}
