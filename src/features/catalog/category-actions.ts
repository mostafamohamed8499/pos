"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { fieldErrorsFrom } from "@/lib/form-state";
import { fail, ok, type ActionResult } from "@/lib/action-result";
import { categorySchema, type CategoryInput } from "./schemas";

export async function saveCategory(id: string | null, input: CategoryInput): Promise<ActionResult> {
  const ctx = await requireEditor();
  const parsed = categorySchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "validation", fieldErrors: fieldErrorsFrom(parsed.error) };

  const supabase = await createClient();
  const values = { name_ar: parsed.data.nameAr, name_en: parsed.data.nameEn ?? null };

  if (id) {
    const { data, error } = await supabase.from("categories").update(values).eq("id", id).select("id");
    if (error) return fail(error);
    if (data.length === 0) return { ok: false, error: "forbidden" };
  } else {
    const { data: last } = await supabase
      .from("categories")
      .select("sort_order")
      .eq("org_id", ctx.org.id)
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    const { error } = await supabase
      .from("categories")
      .insert({ ...values, org_id: ctx.org.id, sort_order: (last?.sort_order ?? -1) + 1 });
    if (error) return fail(error);
  }

  revalidatePath("/categories");
  return ok();
}

export async function setCategoryActive(id: string, isActive: boolean): Promise<ActionResult> {
  await requireEditor();
  const supabase = await createClient();
  const { data, error } = await supabase.from("categories").update({ is_active: isActive }).eq("id", id).select("id");
  if (error) return fail(error);
  if (data.length === 0) return { ok: false, error: "forbidden" };
  revalidatePath("/categories");
  return ok();
}

export async function reorderCategories(ids: string[]): Promise<ActionResult> {
  await requireEditor();
  const parsed = z.array(z.uuid()).max(1000).safeParse(ids);
  if (!parsed.success) return { ok: false, error: "unexpectedError" };
  const supabase = await createClient();
  const { error } = await supabase.rpc("reorder_categories", { p_ids: parsed.data });
  if (error) return fail(error);
  revalidatePath("/categories");
  return ok();
}
