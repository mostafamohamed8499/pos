import type { SellBy } from "@/lib/quantity";

/** One row of search_inventory(), as passed to client components. */
export type InventoryItem = {
  variantId: string;
  productId: string;
  name: string;
  variantName: string | null;
  sku: string | null;
  barcode: string | null;
  sellBy: SellBy;
  onHand: number;
  threshold: number | null;
  status: "ok" | "low" | "out";
};
