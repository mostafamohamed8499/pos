import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Locale } from "@/i18n/config";
import { formatNumber } from "@/lib/format";

/** Previous / next links that keep the current filters. Server component. */
export async function ListPagination({
  page,
  pageSize,
  total,
  searchParams,
  pathname,
}: {
  page: number;
  pageSize: number;
  total: number;
  searchParams: Record<string, string | string[] | undefined>;
  pathname: string;
}) {
  if (total === 0) return null;
  const t = await getTranslations("common");
  const locale = (await getLocale()) as Locale;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));

  const href = (target: number) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(searchParams)) if (typeof v === "string" && k !== "page") params.set(k, v);
    if (target > 1) params.set("page", String(target));
    const q = params.toString();
    return q ? `${pathname}?${q}` : pathname;
  };

  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);

  return (
    <nav className="flex items-center justify-between gap-2" aria-label={t("pagination")}>
      <span className="text-sm text-muted-foreground">
        {t("rangeOf", {
          from: formatNumber(from, locale),
          to: formatNumber(to, locale),
          total: formatNumber(total, locale),
        })}
      </span>
      <div className="flex gap-1">
        <Button variant="outline" size="sm" asChild={page > 1} disabled={page <= 1}>
          {page > 1 ? (
            <Link href={href(page - 1)}>
              <ChevronRightIcon className="ltr:rotate-180" />
              {t("previous")}
            </Link>
          ) : (
            <>
              <ChevronRightIcon className="ltr:rotate-180" />
              {t("previous")}
            </>
          )}
        </Button>
        <Button variant="outline" size="sm" asChild={page < lastPage} disabled={page >= lastPage}>
          {page < lastPage ? (
            <Link href={href(page + 1)}>
              {t("next")}
              <ChevronLeftIcon className="ltr:rotate-180" />
            </Link>
          ) : (
            <>
              {t("next")}
              <ChevronLeftIcon className="ltr:rotate-180" />
            </>
          )}
        </Button>
      </div>
    </nav>
  );
}

/** Parses ?page= safely. */
export function pageFrom(value: string | string[] | undefined): number {
  const n = Number(typeof value === "string" ? value : "1");
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : 1;
}
