"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import Image from "next/image";
import { useLocale, useTranslations } from "next-intl";
import { ImageIcon, ScaleIcon, SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { productImageUrl } from "@/features/catalog/images";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import { formatQuantity } from "@/lib/quantity";
import { cn } from "@/lib/utils";
import { variantLabel } from "../format";
import { PAGE_SIZE } from "../offline/catalog";
import type { PosCategory, PosVariant } from "../types";

export type ProductGridHandle = { focusSearch: () => void; reload: () => void };

/**
 * Category chips, search box and variant tiles. Enter in the search box hands the text to
 * onSubmitQuery (exact code lookup first); a tap on a tile calls onPick.
 */
export const ProductGrid = forwardRef<
  ProductGridHandle,
  {
    categories: PosCategory[];
    /** The till's local catalog search (offline/catalog.ts). */
    search: (opts: { query?: string; categoryId?: string | null; offset?: number }) => Promise<{ items: PosVariant[]; total: number }>;
    onPick: (variant: PosVariant) => void;
    onSubmitQuery: (query: string, results: PosVariant[]) => Promise<boolean>;
  }
>(function ProductGrid({ categories, search, onPick, onSubmitQuery }, ref) {
  const t = useTranslations("pos");
  const locale = useLocale() as Locale;
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // The list remembers which request it answers, so "loading" is derived, not set in the effect.
  const requestKey = `${debounced}|${debounced ? "" : (categoryId ?? "")}|${reloadKey}`;
  const [result, setResult] = useState<{ key: string; items: PosVariant[]; total: number; failed: boolean } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const items = result?.items ?? [];
  const total = result?.total ?? 0;
  const failed = result?.key === requestKey && result.failed;
  const loading = result?.key !== requestKey || loadingMore;

  useImperativeHandle(ref, () => ({
    focusSearch: () => {
      searchRef.current?.focus();
      searchRef.current?.select();
    },
    reload: () => setReloadKey((k) => k + 1),
  }));

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let live = true;
    search({ query: debounced, categoryId: debounced ? null : categoryId })
      .then((r) => live && setResult({ key: requestKey, items: r.items, total: r.total, failed: false }))
      .catch(() => live && setResult((prev) => ({ key: requestKey, items: prev?.items ?? [], total: prev?.total ?? 0, failed: true })));
    return () => {
      live = false;
    };
    // `search` reads the same local database every render; the request key decides when to re-run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced, categoryId, requestKey]);

  async function loadMore() {
    setLoadingMore(true);
    try {
      const r = await search({ query: debounced, categoryId: debounced ? null : categoryId, offset: items.length });
      setResult((prev) => (prev && prev.key === requestKey ? { ...prev, items: [...prev.items, ...r.items] } : prev));
    } catch {
      setResult((prev) => (prev ? { ...prev, failed: true } : prev));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <form
        className="relative"
        role="search"
        onSubmit={async (e) => {
          e.preventDefault();
          const q = query.trim();
          if (!q) return;
          if (await onSubmitQuery(q, debounced === query ? items : [])) setQuery("");
        }}
      >
        <SearchIcon className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          className="h-12 ps-10 pe-14 text-base"
          enterKeyHint="search"
        />
        <kbd className="pointer-events-none absolute end-3 top-1/2 hidden -translate-y-1/2 rounded border px-1.5 text-xs text-muted-foreground [@media(pointer:fine)]:inline">
          F2
        </kbd>
      </form>

      {!debounced && (
        <div className="flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label={t("categories")}>
          {[{ id: null, label: t("allCategories") }, ...categories.map((c) => ({ id: c.id, label: (locale === "en" && c.nameEn) || c.nameAr }))].map(
            (c) => (
              <Button
                key={c.id ?? "all"}
                role="tab"
                aria-selected={categoryId === c.id}
                variant={categoryId === c.id ? "default" : "outline"}
                className="h-10 shrink-0 rounded-full px-4"
                onClick={() => setCategoryId(c.id)}
              >
                {c.label}
              </Button>
            ),
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={loading}>
        {failed && <p className="p-4 text-sm text-destructive">{t("loadFailed")}</p>}
        {!loading && !failed && items.length === 0 && (
          <p className="p-8 text-center text-sm text-muted-foreground">{t("noProducts")}</p>
        )}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2 pb-2">
          {items.map((v) => (
            <li key={v.variantId}>
              <ProductTile variant={v} locale={locale} onPick={onPick} perKg={t("perKg")} />
            </li>
          ))}
        </ul>
        {items.length < total && (
          <Button variant="outline" className="mb-2 h-11 w-full" disabled={loading} onClick={loadMore}>
            {t("loadMore", { count: String(Math.min(PAGE_SIZE, total - items.length)) })}
          </Button>
        )}
      </div>
    </div>
  );
});

function ProductTile({
  variant: v,
  locale,
  onPick,
  perKg,
}: {
  variant: PosVariant;
  locale: Locale;
  onPick: (v: PosVariant) => void;
  perKg: string;
}) {
  const image = productImageUrl(v.imagePath);
  const out = v.trackInventory && v.onHand <= 0;
  const low = v.trackInventory && !out && v.threshold !== null && v.onHand <= v.threshold;
  return (
    <button
      type="button"
      onClick={() => onPick(v)}
      className="flex h-full w-full flex-col overflow-hidden rounded-xl border bg-card text-start shadow-xs transition active:scale-[0.98] hover:border-primary/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <div className="relative flex aspect-[4/3] items-center justify-center bg-muted">
        {image ? (
          <Image src={image} alt="" fill sizes="10rem" unoptimized className="object-cover" />
        ) : (
          <ImageIcon className="size-6 text-muted-foreground/60" />
        )}
        {v.sellBy === "weight" && (
          <ScaleIcon className="absolute end-1.5 top-1.5 size-6 rounded-full bg-background/90 p-1 text-foreground" />
        )}
      </div>
      <div className="flex flex-1 flex-col gap-0.5 p-2">
        <span className="line-clamp-2 text-sm leading-tight font-medium">{variantLabel(v, locale)}</span>
        <span className="mt-auto text-sm font-semibold">
          {formatEgp(v.unitPrice, locale)}
          {v.sellBy === "weight" && <span className="text-xs font-normal text-muted-foreground"> / {perKg}</span>}
        </span>
        {v.trackInventory && (
          <span
            className={cn(
              "text-xs",
              out ? "text-red-700 dark:text-red-400" : low ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
            )}
          >
            {formatQuantity(v.onHand, v.sellBy, locale)}
          </span>
        )}
      </div>
    </button>
  );
}
