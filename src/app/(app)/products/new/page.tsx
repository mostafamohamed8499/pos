import { getLocale } from "next-intl/server";
import { ProductForm } from "@/features/catalog/components/product-form";
import { newVariant } from "@/features/catalog/form-state";
import { loadCategoryOptions } from "@/features/catalog/product-loader";
import { requireEditor } from "@/lib/auth";

export default async function NewProductPage() {
  const ctx = await requireEditor();
  const categories = await loadCategoryOptions(await getLocale());

  return (
    <ProductForm
      orgId={ctx.org.id}
      categories={categories}
      canEdit
      initial={{
        // Client-chosen id so the image can be uploaded into this product's folder before saving.
        id: crypto.randomUUID(),
        isNew: true,
        version: "new",
        nameAr: "",
        nameEn: "",
        categoryId: null,
        imagePath: null,
        isActive: true,
        variants: [newVariant()],
      }}
    />
  );
}
