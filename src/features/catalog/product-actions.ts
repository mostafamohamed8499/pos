"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireEditor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { fail, ok, type ActionResult, type ActionFieldError } from "@/lib/action-result";
import { parseVariant, type ParsedVariant, type VariantText } from "./variant-rules";
import { PRODUCT_IMAGES_BUCKET } from "./images";

export type ProductFormInput = {
  id: string;
  nameAr: string;
  nameEn: string;
  categoryId: string | null;
  imagePath: string | null;
  isActive: boolean;
  variants: Array<VariantText & { id: string | null; isActive: boolean }>;
};

const UUID_WEBP = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

const productSchema = z.object({
  id: z.uuid(),
  nameAr: z.string().trim().min(1, "nameAr").max(200, "nameAr"),
  nameEn: z.string().trim().max(200, "nameEn"),
  categoryId: z.uuid().nullable(),
  isActive: z.boolean(),
});

export async function saveProduct(input: ProductFormInput): Promise<ActionResult<{ id: string }>> {
  const ctx = await requireEditor();
  const fieldErrors: Record<string, ActionFieldError> = {};

  const product = productSchema.safeParse(input);
  if (!product.success) {
    for (const issue of product.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message;
  }
  if (input.variants.length === 0) fieldErrors.variants = "noVariants";

  // Only a file this app uploaded into this org's folder for this product
  // (the database enforces the same shape with products_image_path_check).
  const imagePrefix = `${ctx.org.id}/${input.id}/`;
  const ownImage = (path: string) => path.startsWith(imagePrefix) && UUID_WEBP.test(path.slice(imagePrefix.length));
  if (input.imagePath && !ownImage(input.imagePath)) return { ok: false, error: "forbidden" };

  // `index` is the variant's position in the form, so errors land on the right row
  // even when an earlier variant failed to parse.
  const parsed: Array<ParsedVariant & { id: string | null; is_active: boolean; index: number }> = [];
  input.variants.forEach((variant, index) => {
    const { value, errors } = parseVariant(variant);
    for (const [field, key] of Object.entries(errors)) fieldErrors[`variants.${index}.${field}`] = key;
    if (value) parsed.push({ ...value, id: variant.id, is_active: variant.isActive, index });
  });

  // Duplicates inside the form.
  const seen = { sku: new Map<string, number>(), barcode: new Map<string, number>() };
  for (const v of parsed) {
    for (const kind of ["sku", "barcode"] as const) {
      const value = v[kind];
      if (!value) continue;
      if (seen[kind].has(value)) fieldErrors[`variants.${v.index}.${kind}`] = `${kind}Duplicate`;
      else seen[kind].set(value, v.index);
    }
  }

  const seenPlu = new Map<string, number>();
  for (const v of parsed) {
    if (!v.scale_plu) continue;
    if (seenPlu.has(v.scale_plu)) fieldErrors[`variants.${v.index}.scalePlu`] = "pluDuplicate";
    else seenPlu.set(v.scale_plu, v.index);
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, error: "validation", fieldErrors };

  const supabase = await createClient();

  // Conflicts with other products in this org (RLS limits the lookup to the org).
  const ownIds = new Set(parsed.map((v) => v.id).filter(Boolean));
  const { data: conflicts, error: conflictError } = await supabase.rpc("catalog_conflicts", {
    p_org_id: ctx.org.id,
    p_skus: [...seen.sku.keys()],
    p_barcodes: [...seen.barcode.keys()],
  });
  if (conflictError) return fail(conflictError);
  for (const c of conflicts) {
    if (ownIds.has(c.variant_id)) continue;
    const index = seen[c.kind as "sku" | "barcode"].get(c.value);
    if (index !== undefined) {
      fieldErrors[`variants.${index}.${c.kind}`] = { key: `${c.kind}Taken`, values: { name: c.product_name_ar } };
    }
  }
  // Scale PLUs are unique per org (stored without leading zeros).
  if (seenPlu.size > 0) {
    const { data: pluHits, error: pluError } = await supabase
      .from("product_variants")
      .select("id, scale_plu, product:products!inner(name_ar)")
      .eq("org_id", ctx.org.id)
      .in("scale_plu", [...seenPlu.keys()]);
    if (pluError) return fail(pluError);
    for (const hit of pluHits) {
      const index = hit.scale_plu ? seenPlu.get(hit.scale_plu) : undefined;
      if (index !== undefined && !ownIds.has(hit.id)) {
        fieldErrors[`variants.${index}.scalePlu`] = { key: "pluTaken", values: { name: hit.product.name_ar } };
      }
    }
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, error: "validation", fieldErrors };

  // The image stored before this edit comes from the database, never from the client.
  const { data: existing } = await supabase.from("products").select("image_path").eq("id", input.id).maybeSingle();
  const previousImagePath = existing?.image_path ?? null;

  const { error } = await supabase.rpc("save_product", {
    p_product_id: input.id,
    p_product: {
      org_id: ctx.org.id,
      name_ar: product.data!.nameAr,
      name_en: product.data!.nameEn,
      category_id: product.data!.categoryId,
      image_path: input.imagePath,
      is_active: product.data!.isActive,
    },
    p_variants: parsed.map((v) => ({
      id: v.id ?? undefined,
      name_ar: v.name_ar,
      name_en: v.name_en,
      sell_by: v.sell_by,
      price: v.price,
      price_per_kg: v.price_per_kg,
      cost: v.cost,
      sku: v.sku,
      barcode: v.barcode,
      low_stock_threshold: v.low_stock_threshold,
      scale_plu: v.scale_plu,
      is_active: v.is_active,
    })),
  });
  if (error) {
    // Unit <-> weight is fixed once a variant has stock history (private.assert_sell_by_unchanged).
    if (error.hint === "sell_by_locked") {
      const index = input.variants.findIndex((v) => v.id === error.details);
      return { ok: false, error: "validation", fieldErrors: { [`variants.${Math.max(index, 0)}.sellBy`]: "sellByLocked" } };
    }
    return fail(error);
  }

  if (previousImagePath && previousImagePath !== input.imagePath && ownImage(previousImagePath)) {
    // Best effort: an orphaned file is harmless, a failed save is not.
    await supabase.storage.from(PRODUCT_IMAGES_BUCKET).remove([previousImagePath]);
  }

  revalidatePath("/products");
  revalidatePath(`/products/${input.id}`);
  return ok({ id: input.id });
}

export async function setProductActive(id: string, isActive: boolean): Promise<ActionResult> {
  await requireEditor();
  const supabase = await createClient();
  const { data, error } = await supabase.from("products").update({ is_active: isActive }).eq("id", id).select("id");
  if (error) return fail(error);
  if (data.length === 0) return { ok: false, error: "forbidden" };
  revalidatePath("/products");
  revalidatePath(`/products/${id}`);
  return ok();
}
