import type { PostgrestError } from "@supabase/supabase-js";

// Result of a non-form Server Action. Errors are translation keys under "common"
// or a feature namespace; the client translates them.
/** A translation key, or a key plus ICU values (e.g. the conflicting product's name). */
export type ActionFieldError = string | { key: string; values: Record<string, string> };

export type ActionResult<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; error: string; fieldErrors?: Record<string, ActionFieldError> };

export function ok(): ActionResult;
export function ok<T>(data: T): ActionResult<T>;
export function ok<T>(data?: T): ActionResult<T | undefined> {
  return { ok: true, data };
}

/** Maps a database error to a translation key. RLS denials become "forbidden". */
export function fail(error: PostgrestError | { code?: string } | null | undefined): { ok: false; error: string } {
  if (error?.code === "42501") return { ok: false, error: "forbidden" };
  return { ok: false, error: "unexpectedError" };
}
