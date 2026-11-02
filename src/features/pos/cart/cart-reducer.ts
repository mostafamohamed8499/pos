import { gramsForPrice, priceOrder, weightGross, type Discount, type PricedOrder } from "@/lib/pricing";
import type { KindApproval } from "../offline/outbox";
import type { PosCustomer, PosVariant } from "../types";

// The cart is pure state: every change goes through this reducer, so it can be unit-tested,
// parked in localStorage and resumed. Money in piasters, quantity in pieces or grams.

export type CartLine = {
  key: string;
  variant: PosVariant;
  /** Pieces, or grams for weight items. */
  quantity: number;
  discount: Discount | null;
  /** Set for scale-printed labels: the quantity comes from the label and can't be edited. */
  scale: { barcode: string; price: number | null } | null;
  /** A price the member typed instead of the catalog's (per piece or per kg), with the price_override permission. */
  priceOverride?: number | null;
};

/** The member a cart belongs to (id = their user id). Only its owner sells it (others need a manager approval to take it over). */
export type CartOwner = { id: string; memberId: string; name: string | null };

/**
 * An owner/manager approval of this cart's discounts: signed on the till with the approver's
 * till key (works offline, capped by the org), or given by the server's PIN check online.
 */
export type CartApproval =
  | { approverMemberId: string; amount: number; keyId: string; proof: string }
  | { approverMemberId: string; amount: number; approvalId: string };

export type Cart = {
  owner: CartOwner;
  /** Idempotency key of the sale. Kept across retries and parking; replaced after a sale. */
  clientUuid: string;
  lines: CartLine[];
  orderDiscount: Discount | null;
  customer: PosCustomer | null;
  note: string;
  /** Manager approval for this cart's discounts; cleared whenever discounts or lines change. */
  approval: CartApproval | null;
  /** Approval of this cart's price overrides (when the role needs one). */
  overrideApproval?: KindApproval | null;
  startedAt: string;
  /** When the first line went in (a paused subscription still lets that sale finish). */
  firstLineAt?: string;
};

export type CartAction =
  | { type: "add"; variant: PosVariant; quantity: number; key: string; scale?: CartLine["scale"]; at?: string }
  | { type: "setQuantity"; key: string; quantity: number }
  | { type: "setLineDiscount"; key: string; discount: Discount | null }
  | { type: "setPriceOverride"; key: string; price: number | null }
  | { type: "setOverrideApproval"; approval: KindApproval | null }
  | { type: "remove"; key: string }
  | { type: "setOrderDiscount"; discount: Discount | null }
  | { type: "setCustomer"; customer: PosCustomer | null }
  | { type: "setNote"; note: string }
  | { type: "setApproval"; approval: CartApproval | null }
  | { type: "updatePrices"; variants: PosVariant[] }
  | { type: "load"; cart: Cart }
  /** New idempotency key for the same cart (its old key already belongs to a completed sale). */
  | { type: "rekey"; clientUuid: string }
  /** A held order of another user, resumed with a manager's approval, now belongs to the resumer. */
  | { type: "takeOver"; owner: CartOwner }
  | { type: "clear"; clientUuid: string; startedAt: string };

export function emptyCart(clientUuid: string, startedAt: string, owner: CartOwner): Cart {
  return { owner, clientUuid, lines: [], orderDiscount: null, customer: null, note: "", approval: null, startedAt };
}

/** Price of a line before discounts. */
export function lineGross(line: CartLine): number {
  if (line.scale?.price != null) return line.scale.price;
  const price = lineUnitPrice(line);
  return line.variant.sellBy === "unit" ? line.quantity * price : weightGross(line.quantity, price);
}

/** What the line charges per piece (or per kg): the override when there is one. */
export function lineUnitPrice(line: CartLine): number {
  return line.priceOverride ?? line.variant.unitPrice;
}

export function priceCart(cart: Cart, pricesIncludeTax: boolean): PricedOrder {
  return priceOrder(
    cart.lines.map((l) => ({ gross: lineGross(l), taxRateBp: l.variant.taxRateBp, discount: l.discount })),
    cart.orderDiscount,
    pricesIncludeTax,
  );
}

const MAX_PIECES = 100_000;
const MAX_GRAMS = 1_000_000;

function validQuantity(line: Pick<CartLine, "variant">, quantity: number) {
  const max = line.variant.sellBy === "unit" ? MAX_PIECES : MAX_GRAMS;
  return Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= max;
}

export function cartReducer(cart: Cart, action: CartAction): Cart {
  switch (action.type) {
    case "add": {
      if (!validQuantity({ variant: action.variant }, action.quantity)) return cart;
      // Tapping a unit item again adds a piece to its plain line instead of a new line.
      if (action.variant.sellBy === "unit" && !action.scale) {
        const existing = cart.lines.find((l) => l.variant.variantId === action.variant.variantId && !l.scale);
        if (existing && validQuantity(existing, existing.quantity + action.quantity)) {
          return {
            ...cart,
            approval: null,
            lines: cart.lines.map((l) =>
              l === existing ? { ...l, variant: action.variant, quantity: l.quantity + action.quantity } : l,
            ),
          };
        }
      }
      const line: CartLine = {
        key: action.key,
        variant: action.variant,
        quantity: action.quantity,
        discount: null,
        scale: action.scale ?? null,
      };
      return { ...cart, approval: null, lines: [...cart.lines, line], firstLineAt: cart.lines.length ? cart.firstLineAt : action.at };
    }
    case "setQuantity":
      return {
        ...cart,
        approval: null,
        lines: cart.lines.map((l) =>
          l.key === action.key && !l.scale && validQuantity(l, action.quantity) ? { ...l, quantity: action.quantity } : l,
        ),
      };
    case "setLineDiscount":
      return {
        ...cart,
        approval: null,
        lines: cart.lines.map((l) => (l.key === action.key ? { ...l, discount: action.discount } : l)),
      };
    case "setPriceOverride":
      return {
        ...cart,
        approval: null,
        lines: cart.lines.map((l) =>
          l.key === action.key && !l.scale && (action.price === null || (Number.isSafeInteger(action.price) && action.price >= 0))
            ? { ...l, priceOverride: action.price === l.variant.unitPrice ? null : action.price }
            : l,
        ),
      };
    case "setOverrideApproval":
      return { ...cart, overrideApproval: action.approval };
    case "remove":
      return { ...cart, approval: null, lines: cart.lines.filter((l) => l.key !== action.key) };
    case "setOrderDiscount":
      return { ...cart, approval: null, orderDiscount: action.discount };
    case "setCustomer":
      return { ...cart, customer: action.customer };
    case "setNote":
      return { ...cart, note: action.note.slice(0, 500) };
    case "setApproval":
      return { ...cart, approval: action.approval };
    case "updatePrices": {
      const byId = new Map(action.variants.map((v) => [v.variantId, v]));
      return {
        ...cart,
        approval: null,
        lines: cart.lines.map((l) => {
          const v = byId.get(l.variant.variantId);
          if (!v) return l;
          // A price label charges its printed price; its grams follow the current price per kg
          // (the server derives them the same way).
          if (l.scale?.price != null) return { ...l, variant: v, quantity: gramsForPrice(l.scale.price, v.unitPrice) };
          return { ...l, variant: v };
        }),
      };
    }
    case "load":
      return action.cart;
    case "rekey":
      return { ...cart, clientUuid: action.clientUuid, approval: null, overrideApproval: null };
    case "takeOver":
      return { ...cart, owner: action.owner, approval: null };
    case "clear":
      return emptyCart(action.clientUuid, action.startedAt, cart.owner);
  }
}
