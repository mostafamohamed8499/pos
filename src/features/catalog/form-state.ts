import type { SellBy } from "@/lib/quantity";

// Product form state: strings exactly as a person types them (EGP, kg).
// Plain module (no "use client") so server pages can build initial state too.

export type VariantFormState = {
  key: string;
  id: string | null;
  nameAr: string;
  nameEn: string;
  sellBy: SellBy;
  price: string;
  pricePerKg: string;
  cost: string;
  sku: string;
  barcode: string;
  lowStock: string;
  scalePlu: string;
  isActive: boolean;
};

export type ProductFormState = {
  id: string;
  isNew: boolean;
  /** Saved version (products.updated_at). The form remounts when it changes, so its
   *  state always matches the database after a save (new variants get their ids). */
  version: string;
  nameAr: string;
  nameEn: string;
  categoryId: string | null;
  imagePath: string | null;
  isActive: boolean;
  variants: VariantFormState[];
};

export function newVariant(sellBy: SellBy = "unit"): VariantFormState {
  return {
    key: crypto.randomUUID(),
    id: null,
    nameAr: "",
    nameEn: "",
    sellBy,
    price: "",
    pricePerKg: "",
    cost: "",
    sku: "",
    barcode: "",
    lowStock: "",
    scalePlu: "",
    isActive: true,
  };
}

