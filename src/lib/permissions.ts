import type { Piasters } from "./money";

// The permission matrix as the till and the screens see it. Mirrors private.permission_for
// (supabase/migrations/20261031000017_permissions.sql). The database enforces it; this only
// decides what the UI offers (do it, ask for a manager PIN, or hide it).

export type PermissionLevel = "allow" | "approve" | "deny";

export type PermissionKey =
  | "refund"
  | "return_no_receipt"
  | "void_line"
  | "void_cart"
  | "price_override"
  | "no_sale"
  | "reprint"
  | "view_shift_totals"
  | "cash_movement";

export const PERMISSION_KEYS: PermissionKey[] = [
  "refund",
  "return_no_receipt",
  "void_line",
  "void_cart",
  "price_override",
  "no_sale",
  "reprint",
  "view_shift_totals",
  "cash_movement",
];

export type Role = "owner" | "manager" | "cashier";

export type RolePermissions = Record<PermissionKey, PermissionLevel> & {
  role: Role;
  max_discount_bp: number;
  refund_limit: Piasters | null;
  cash_movement_limit: Piasters | null;
};

/** Amount above which "allow" needs an approval. */
const LIMIT_OF: Partial<Record<PermissionKey, "refund_limit" | "cash_movement_limit">> = {
  refund: "refund_limit",
  cash_movement: "cash_movement_limit",
};

/** What `role` may do for an action worth `amount` piasters. Unknown roles get nothing. */
export function permissionFor(
  matrix: RolePermissions[],
  role: Role,
  key: PermissionKey,
  amount: Piasters = 0,
): PermissionLevel {
  if (role === "owner") return "allow";
  const row = matrix.find((r) => r.role === role);
  if (!row) return "deny";
  const level = row[key];
  const limitKey = LIMIT_OF[key];
  if (level === "allow" && limitKey) {
    const limit = row[limitKey];
    if (limit != null && amount > limit) return "approve";
  }
  return level;
}

/** Can this approver (owner/manager) approve `key` for `amount`? Their own row must allow it outright. */
export function canApprove(matrix: RolePermissions[], approverRole: Role, key: PermissionKey, amount: Piasters = 0): boolean {
  return approverRole !== "cashier" && permissionFor(matrix, approverRole, key, amount) === "allow";
}

/** The role's discount limit in basis points of the subtotal (owners: none). */
export function maxDiscountBp(matrix: RolePermissions[], role: Role): number {
  if (role === "owner") return 10000;
  return matrix.find((r) => r.role === role)?.max_discount_bp ?? 0;
}
