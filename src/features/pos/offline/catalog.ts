"use client";

import { intlLocale } from "@/i18n/config";
import { normalizeSearch } from "@/lib/search-normalize";
import { parseScaleBarcode, type ScaleFormat } from "@/lib/scale-barcode";
import type { PosCustomer, PosVariant } from "../types";
import type { PosDb, ProductRow, VariantRow } from "./db";

// The sell screen's catalog reads, from the till's database. Same rules as pos_variants /
// pos_find_code: active products and variants only, an exact SKU/barcode match wins over a
// name search, sorted by product name; stock is the last pulled on-hand minus this till's
// sales the server hasn't counted yet.

function toVariant(v: VariantRow, p: ProductRow, onHand: number): PosVariant {
  return {
    variantId: v.id,
    productId: p.id,
    nameAr: p.nameAr,
    nameEn: p.nameEn,
    variantNameAr: v.nameAr,
    variantNameEn: v.nameEn,
    sellBy: v.sellBy,
    unitPrice: (v.sellBy === "unit" ? v.price : v.pricePerKg) ?? 0,
    taxRateBp: p.taxRateBp,
    sku: v.sku,
    barcode: v.barcode,
    imagePath: p.imagePath,
    categoryId: p.categoryId,
    trackInventory: v.trackInventory,
    onHand,
    threshold: v.lowStockThreshold,
  };
}

/** Quantity of each variant sold on this till and not yet in the server's stock. */
export async function unsyncedStock(db: PosDb): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const sales = await db.sales.where("syncStatus").anyOf("pending", "syncing", "failed").toArray();
  for (const s of sales) for (const x of s.stock) out.set(x.variantId, (out.get(x.variantId) ?? 0) + x.quantity);
  return out;
}

async function withStock(db: PosDb, rows: Array<{ v: VariantRow; p: ProductRow }>): Promise<PosVariant[]> {
  const [levels, sold] = await Promise.all([db.stock.bulkGet(rows.map((r) => r.v.id)), unsyncedStock(db)]);
  return rows.map(({ v, p }, i) => toVariant(v, p, (levels[i]?.onHand ?? 0) - (sold.get(v.id) ?? 0)));
}

/** Tiles per page of the sell screen's grid. */
export const PAGE_SIZE = 48;

const collator = new Intl.Collator(intlLocale("ar"), { sensitivity: "variant", numeric: false });

export async function searchVariants(
  db: PosDb,
  opts: { query?: string; categoryId?: string | null; offset?: number; limit: number },
): Promise<{ items: PosVariant[]; total: number }> {
  const query = opts.query?.trim() ?? "";
  const products = new Map((await db.products.toArray()).filter((p) => p.isActive).map((p) => [p.id, p]));
  let variants = (await db.variants.toArray()).filter((v) => v.isActive && products.has(v.productId));

  if (opts.categoryId) variants = variants.filter((v) => products.get(v.productId)!.categoryId === opts.categoryId);
  if (query) {
    const exact = variants.filter((v) => v.sku === query || v.barcode === query);
    if (exact.length) variants = exact;
    else {
      const needle = normalizeSearch(query);
      variants = variants.filter((v) => products.get(v.productId)!.searchText.includes(needle));
    }
  }

  const rows = variants
    .map((v) => ({ v, p: products.get(v.productId)! }))
    .sort((a, b) => collator.compare(a.p.nameAr, b.p.nameAr) || a.v.sortOrder - b.v.sortOrder || (a.v.id < b.v.id ? -1 : 1));
  const offset = opts.offset ?? 0;
  return { items: await withStock(db, rows.slice(offset, offset + opts.limit)), total: rows.length };
}

export type CodeMatch = { variant: PosVariant; scaleGrams: number | null; scalePrice: number | null };

/** Exact barcode, then SKU, then a scale label of the store's format. */
export async function findCode(db: PosDb, rawCode: string, format: ScaleFormat): Promise<CodeMatch | null> {
  const code = rawCode.trim();
  if (!code) return null;
  let variant = (await db.variants.where("barcode").equals(code).first()) ?? (await db.variants.where("sku").equals(code).first());
  let scaleGrams: number | null = null;
  let scalePrice: number | null = null;
  if (!variant) {
    const label = parseScaleBarcode(code, format);
    if (!label) return null;
    variant = (await db.variants.where("scalePlu").equals(label.plu).toArray()).find((v) => v.sellBy === "weight" && v.isActive);
    if (!variant) return null;
    scaleGrams = label.grams;
    scalePrice = label.price;
  }
  const product = await db.products.get(variant.productId);
  if (!product || !variant.isActive || !product.isActive) return null;
  const [item] = await withStock(db, [{ v: variant, p: product }]);
  return { variant: item, scaleGrams, scalePrice };
}

/** Phone prefix or name match among active customers (customers added on this till included). */
export async function searchCustomers(db: PosDb, query: string, phoneDigits: string | null): Promise<PosCustomer[]> {
  const q = normalizeSearch(query.trim());
  if (!q) return [];
  const all = await db.customers.toArray();
  return all
    .filter((c) => c.isActive && (phoneDigits ? (c.phone ?? "").startsWith(phoneDigits) : normalizeSearch(c.name).includes(q)))
    .sort((a, b) => collator.compare(a.name, b.name))
    .slice(0, 10)
    .map((c) => ({ id: c.id, name: c.name, phone: c.phone }));
}
