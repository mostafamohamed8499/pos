"use client";

import { useEffect, useRef } from "react";
import { useLocale, useTranslations } from "next-intl";
import { MinusIcon, PauseIcon, PlusIcon, ShoppingCartIcon, TagIcon, UserIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import type { PricedOrder } from "@/lib/pricing";
import { formatQuantity } from "@/lib/quantity";
import { cn } from "@/lib/utils";
import type { Cart } from "../cart/cart-reducer";
import { formatDiscount, variantLabel } from "../format";

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="ms-1 hidden rounded border border-current/30 px-1 text-[10px] font-normal opacity-70 [@media(pointer:fine)]:inline">
      {children}
    </kbd>
  );
}

export function CartPanel({
  cart,
  priced,
  selectedKey,
  parkedCount,
  onSelect,
  onEditLine,
  onStep,
  onRemove,
  onOrderDiscount,
  onCustomer,
  onPark,
  onParked,
  onNew,
  onPay,
}: {
  cart: Cart;
  priced: PricedOrder;
  selectedKey: string | null;
  parkedCount: number;
  onSelect: (key: string) => void;
  onEditLine: (key: string) => void;
  onStep: (key: string, delta: number) => void;
  onRemove: (key: string) => void;
  onOrderDiscount: () => void;
  onCustomer: () => void;
  onPark: () => void;
  onParked: () => void;
  onNew: () => void;
  onPay: () => void;
}) {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  const listRef = useRef<HTMLUListElement>(null);
  const empty = cart.lines.length === 0;

  // Keep the selected (usually the newest) line in view.
  useEffect(() => {
    listRef.current?.querySelector(`[data-key="${selectedKey}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedKey, cart.lines.length]);

  return (
    <section aria-label={t("cart")} className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{t("currentOrder")}</h2>
        <Button variant={cart.customer ? "secondary" : "outline"} className="h-10 max-w-[60%]" onClick={onCustomer}>
          <UserIcon />
          <span className="truncate">{cart.customer?.name ?? t("addCustomer")}</span>
        </Button>
      </div>

      <ul ref={listRef} className="min-h-0 flex-1 divide-y overflow-y-auto rounded-lg border" aria-label={t("cartLines")}>
        {empty && (
          <li className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
            <ShoppingCartIcon className="size-8 opacity-50" />
            {t("emptyCart")}
          </li>
        )}
        {cart.lines.map((line, i) => {
          const p = priced.lines[i];
          const v = line.variant;
          const selected = line.key === selectedKey;
          return (
            <li
              key={line.key}
              data-key={line.key}
              aria-current={selected || undefined}
              className={cn("flex items-start gap-2 px-3 py-2", selected && "bg-primary/5 ring-1 ring-primary/30 ring-inset")}
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-start"
                onClick={() => {
                  onSelect(line.key);
                  onEditLine(line.key);
                }}
              >
                <div className="truncate font-medium">{variantLabel(v, locale)}</div>
                <div className="text-sm text-muted-foreground">
                  {formatQuantity(line.quantity, v.sellBy, locale)} × {formatEgp(v.unitPrice, locale)}
                  {v.sellBy === "weight" && ` / ${t("perKg")}`}
                  {line.scale && ` · ${t("scaleLabel")}`}
                </div>
                {line.discount && p.lineDiscount > 0 && (
                  <div className="text-sm text-emerald-700 dark:text-emerald-400">
                    {t("discountLine", { discount: formatDiscount(line.discount, locale) })} −{formatEgp(p.lineDiscount, locale)}
                  </div>
                )}
              </button>
              {v.sellBy === "unit" && !line.scale && (
                <div className="flex items-center gap-1">
                  <Button variant="outline" size="icon-lg" aria-label={t("decrease")} onClick={() => onStep(line.key, -1)} disabled={line.quantity <= 1}>
                    <MinusIcon />
                  </Button>
                  <span className="w-8 text-center tabular-nums">{line.quantity}</span>
                  <Button variant="outline" size="icon-lg" aria-label={t("increase")} onClick={() => onStep(line.key, 1)}>
                    <PlusIcon />
                  </Button>
                </div>
              )}
              <div className="flex flex-col items-end gap-1">
                <span className="font-semibold tabular-nums">{formatEgp(p.gross - p.lineDiscount, locale)}</span>
                <Button variant="ghost" size="icon-sm" aria-label={t("removeLine")} onClick={() => onRemove(line.key)}>
                  <XIcon />
                </Button>
              </div>
            </li>
          );
        })}
      </ul>

      <dl className="flex flex-col gap-1 text-sm">
        <div className="flex justify-between">
          <dt>{t("subtotal")}</dt>
          <dd className="tabular-nums">{formatEgp(priced.subtotal, locale)}</dd>
        </div>
        {priced.lineDiscountTotal > 0 && (
          <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
            <dt>{t("lineDiscounts")}</dt>
            <dd className="tabular-nums">−{formatEgp(priced.lineDiscountTotal, locale)}</dd>
          </div>
        )}
        <div className="flex items-center justify-between">
          <dt>
            <Button variant="link" className="h-auto p-0" onClick={onOrderDiscount} disabled={empty}>
              <TagIcon />
              {cart.orderDiscount ? t("orderDiscountValue", { discount: formatDiscount(cart.orderDiscount, locale) }) : t("addOrderDiscount")}
            </Button>
          </dt>
          {priced.orderDiscount > 0 && (
            <dd className="text-emerald-700 tabular-nums dark:text-emerald-400">−{formatEgp(priced.orderDiscount, locale)}</dd>
          )}
        </div>
        {priced.taxTotal > 0 && (
          <div className="flex justify-between text-muted-foreground">
            <dt>{t("tax")}</dt>
            <dd className="tabular-nums">{formatEgp(priced.taxTotal, locale)}</dd>
          </div>
        )}
        <div className="flex justify-between text-xl font-bold">
          <dt>{t("total")}</dt>
          <dd className="tabular-nums">{formatEgp(priced.total, locale)}</dd>
        </div>
      </dl>

      <div className="grid grid-cols-3 gap-2">
        <Button variant="outline" className="h-11" onClick={onPark} disabled={empty}>
          <PauseIcon />
          {t("park")}
          <Kbd>F4</Kbd>
        </Button>
        <Button variant="outline" className="h-11" onClick={onParked}>
          {t("parkedCount", { count: String(parkedCount) })}
        </Button>
        <Button variant="outline" className="h-11" onClick={onNew}>
          {t("newOrder")}
          <Kbd>F8</Kbd>
        </Button>
      </div>
      <Button size="lg" className="h-14 text-lg" onClick={onPay} disabled={empty}>
        {t("pay", { amount: formatEgp(priced.total, locale) })}
        <Kbd>F9</Kbd>
      </Button>
    </section>
  );
}
