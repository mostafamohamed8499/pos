import type { SellBy } from "@/lib/quantity";

/** A sellable variant as the sell screen shows it (one row of pos_variants / pos_find_code). */
export type PosVariant = {
  variantId: string;
  productId: string;
  nameAr: string;
  nameEn: string | null;
  variantNameAr: string | null;
  variantNameEn: string | null;
  sellBy: SellBy;
  /** Per piece for unit items, per kg for weight items. */
  unitPrice: number;
  taxRateBp: number;
  sku: string | null;
  barcode: string | null;
  imagePath: string | null;
  categoryId: string | null;
  trackInventory: boolean;
  onHand: number;
  threshold: number | null;
};

/** Device-local register choice (cookie). */
export type RegisterChoice = { storeId: string; registerId: string };

export type PosCategory = { id: string; nameAr: string; nameEn: string | null };

export type PosCustomer = { id: string; name: string; phone: string | null };

/** What the sell screen needs from the server for the active register. */
export type PosContext = {
  orgId: string;
  orgName: string;
  role: "owner" | "manager" | "cashier";
  store: { id: string; name: string; code: string; phone: string | null; address: string | null;
    receiptHeader: string | null; receiptFooter: string | null; scaleFormat: unknown };
  register: { id: string; name: string; code: string };
  shift: { id: string; openedAt: string; openedByName: string | null; cashierMemberId: string | null };
  /** The member selling now (signed in, or unlocked with their PIN): owner of the open cart. */
  user: { id: string; memberId: string; name: string | null };
  /** The selling member's discount limit (basis points of the subtotal) from the permission matrix. */
  maxDiscountBp: number;
  pricesIncludeTax: boolean;
  categories: PosCategory[];
};
