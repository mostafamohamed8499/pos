"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

/** Re-runs a refused sale from the copy the till reported (same client_uuid: it can't land twice). */
export async function retryFailure(clientUuid: string): Promise<ActionResult<{ receiptNumber: string | null; hint: string | null }>> {
  await requireEditor();
  if (!z.uuid().safeParse(clientUuid).success) return { ok: false, error: "validation" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("retry_sync_failure", { p_client_uuid: clientUuid });
  if (error) return fail(error);
  const r = data as { ok: boolean; receipt_number?: string; hint?: string };
  revalidatePath("/sync");
  return ok({ receiptNumber: r.ok ? (r.receipt_number ?? null) : null, hint: r.ok ? null : (r.hint ?? "unexpected") });
}

const resolveSchema = z.object({ kind: z.enum(["flag", "failure"]), id: z.uuid(), note: z.string().max(500) });

/** A flag reviewed, or a refused sale closed with a note (e.g. "re-entered by hand"). */
export async function resolveItem(input: z.input<typeof resolveSchema>): Promise<ActionResult> {
  await requireEditor();
  const parsed = resolveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation" };
  if (parsed.data.kind === "failure" && !parsed.data.note.trim()) {
    return { ok: false, error: "validation", fieldErrors: { note: "required" } };
  }
  const supabase = await createClient();
  const { error } = await supabase.rpc("resolve_sync_item", {
    p_kind: parsed.data.kind,
    p_id: parsed.data.id,
    p_note: parsed.data.note,
  });
  if (error) return fail(error);
  revalidatePath("/sync");
  return ok();
}
