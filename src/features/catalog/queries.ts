import type { SellBy } from "@/lib/quantity";

/** Used when a user has no accessible branch: stock reads as zero everywhere. */
export const NO_STORE = "00000000-0000-0000-0000-000000000000";

// Shape of one entry in search_products().variants.
export type ProductVariantSummary = {
  id: string;
  name_ar: string | null;
  name_en: string | null;
  sell_by: SellBy;
  price: number | null;
  price_per_kg: number | null;
  sku: string | null;
  barcode: string | null;
  on_hand: number;
  low_stock_threshold: number | null;
  is_active: boolean;
  track_inventory: boolean;
};

const STOCK = ["ok", "low", "out", "attention"] as const;
const STATUS = ["active", "archived", "all"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RawParams = Record<string, string | string[] | undefined>;
const str = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Validates list filters from the URL; anything unexpected falls back to the default. */
export function productListParams(params: RawParams) {
  const q = str(params.q)?.slice(0, 100) ?? null;
  const category = str(params.category);
  const stock = str(params.stock);
  const status = str(params.status);
  const result = {
    q,
    category: category && UUID.test(category) ? category : null,
    stock: (STOCK as readonly string[]).includes(stock ?? "") ? (stock as (typeof STOCK)[number]) : "all",
    status: (STATUS as readonly string[]).includes(status ?? "") ? (status as (typeof STATUS)[number]) : "active",
  };
  return { ...result, isFiltered: !!(result.q || result.category || result.stock !== "all" || result.status !== "active") };
}
