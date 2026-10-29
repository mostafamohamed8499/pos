import type { Piasters } from "./money";

// Cart pricing. Mirrors private.price_order / private.discount_amount in
// supabase/migrations/20261029000012_pos.sql; both are tested with the same vectors
// (tests/unit/pricing.test.ts and supabase/tests/09_sales.test.sql). The server
// recomputes everything and refuses a sale whose total differs.

/** percent: basis points (1000 = 10%); amount: piasters. */
export type Discount = { kind: "percent"; value: number } | { kind: "amount"; value: Piasters };

export type PricingLine = { gross: Piasters; taxRateBp?: number; discount?: Discount | null };

export type PricedLine = {
  gross: Piasters;
  lineDiscount: Piasters;
  orderDiscountShare: Piasters;
  tax: Piasters;
  lineTotal: Piasters;
};

export type PricedOrder = {
  lines: PricedLine[];
  subtotal: Piasters;
  lineDiscountTotal: Piasters;
  orderDiscount: Piasters;
  discountTotal: Piasters;
  taxTotal: Piasters;
  total: Piasters;
};

/** a / b rounded half-up, for a >= 0 and b > 0 (BigInt, so products never lose precision). */
export function divRound(a: bigint, b: bigint): bigint {
  return (a * BigInt(2) + b) / (b * BigInt(2));
}

/** Piasters of a line weighed in grams at a price per kg: round_half_up(g × ppk / 1000). */
export function weightGross(grams: number, pricePerKg: Piasters): Piasters {
  return Number(divRound(BigInt(grams) * BigInt(pricePerKg), BigInt(1000)));
}

/** Grams a price-embedded scale label stands for: round_half_up(price × 1000 / ppk). */
export function gramsForPrice(price: Piasters, pricePerKg: Piasters): number {
  if (pricePerKg <= 0) return 0;
  return Number(divRound(BigInt(price) * BigInt(1000), BigInt(pricePerKg)));
}

export function isValidDiscount(discount: Discount): boolean {
  if (!Number.isSafeInteger(discount.value) || discount.value < 0) return false;
  return discount.kind === "amount" || (discount.kind === "percent" && discount.value <= 10000);
}

export function discountAmount(base: Piasters, discount: Discount | null | undefined): Piasters {
  if (!discount) return 0;
  if (!isValidDiscount(discount)) throw new RangeError("invalid discount");
  if (discount.kind === "amount") return Math.min(discount.value, base);
  return Number(divRound(BigInt(base) * BigInt(discount.value), BigInt(10000)));
}

/**
 * Line discounts first, then the order discount on the sum of nets, split across lines
 * proportionally (largest remainder, ties to the earlier line). Tax per line is either
 * included in the price or added on top.
 */
export function priceOrder(
  lines: PricingLine[],
  orderDiscount: Discount | null | undefined,
  pricesIncludeTax: boolean,
): PricedOrder {
  const gross = lines.map((l) => l.gross);
  const lineDiscount = lines.map((l) => discountAmount(l.gross, l.discount));
  const net = gross.map((g, i) => g - lineDiscount[i]);
  const sumNet = net.reduce((a, b) => a + b, 0);
  const odisc = discountAmount(sumNet, orderDiscount);

  const shares = net.map(() => 0);
  const rems = net.map(() => BigInt(0));
  if (sumNet > 0) {
    const d = BigInt(odisc);
    const s = BigInt(sumNet);
    net.forEach((n, i) => {
      shares[i] = Number((d * BigInt(n)) / s);
      rems[i] = (d * BigInt(n)) % s;
    });
  }
  let left = odisc - shares.reduce((a, b) => a + b, 0);
  const order = rems
    .map((rem, idx) => ({ rem, idx }))
    .sort((a, b) => (a.rem === b.rem ? a.idx - b.idx : a.rem > b.rem ? -1 : 1));
  for (const { idx } of order) {
    if (left <= 0) break;
    shares[idx] += 1;
    left -= 1;
  }

  const priced = lines.map((line, i): PricedLine => {
    const bp = line.taxRateBp ?? 0;
    let lineTotal = net[i] - shares[i];
    let tax = 0;
    if (bp > 0) {
      if (pricesIncludeTax) {
        tax = Number(divRound(BigInt(lineTotal) * BigInt(bp), BigInt(10000 + bp)));
      } else {
        tax = Number(divRound(BigInt(lineTotal) * BigInt(bp), BigInt(10000)));
        lineTotal += tax;
      }
    }
    return { gross: gross[i], lineDiscount: lineDiscount[i], orderDiscountShare: shares[i], tax, lineTotal };
  });

  const sum = (key: keyof PricedLine) => priced.reduce((a, l) => a + l[key], 0);
  const lineDiscountTotal = sum("lineDiscount");
  return {
    lines: priced,
    subtotal: sum("gross"),
    lineDiscountTotal,
    orderDiscount: odisc,
    discountTotal: lineDiscountTotal + odisc,
    taxTotal: sum("tax"),
    total: sum("lineTotal"),
  };
}

/** True when a cashier's discounts exceed the org limit (same rule as complete_order). */
export function needsApproval(discountTotal: Piasters, subtotal: Piasters, maxBp: number): boolean {
  return discountTotal > 0 && discountTotal * 10000 > subtotal * maxBp;
}
