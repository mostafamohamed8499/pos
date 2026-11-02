import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";

type Point = { hour: number; today: number; yesterday: number; today_orders: number };

/** Sales per hour of the business day: today's bars, yesterday as a lighter bar behind. Server-rendered SVG. */
export async function HourlyChart({ points, cutoff, currentHour }: { points: Point[]; cutoff: number; currentHour: number }) {
  const t = await getTranslations("dashboard");
  const locale = (await getLocale()) as Locale;
  // Hours in business-day order (cutoff first), trimmed to the ones with sales (and the current hour).
  const order = Array.from({ length: 24 }, (_, i) => (cutoff + i) % 24);
  const byHour = new Map(points.map((p) => [p.hour, p]));
  const used = order.filter((h) => h === currentHour || (byHour.get(h)?.today ?? 0) > 0 || (byHour.get(h)?.yesterday ?? 0) > 0);
  if (used.length === 0) return <p className="text-sm text-muted-foreground">{t("noSalesYet")}</p>;
  const first = order.indexOf(used[0]);
  const last = order.indexOf(used[used.length - 1]);
  const hours = order.slice(first, last + 1);
  const max = Math.max(1, ...hours.map((h) => Math.max(byHour.get(h)?.today ?? 0, byHour.get(h)?.yesterday ?? 0)));
  const W = 28;
  const H = 140;
  const width = hours.length * W;

  return (
    <figure className="flex flex-col gap-2">
      <div dir="ltr" className="overflow-x-auto">
        <svg role="img" aria-label={t("hourlyTitle")} width={Math.max(width, 280)} height={H + 22} viewBox={`0 0 ${Math.max(width, 280)} ${H + 22}`}>
          {hours.map((h, i) => {
            const p = byHour.get(h);
            const today = p?.today ?? 0;
            const yesterday = p?.yesterday ?? 0;
            const ty = (today / max) * H;
            const yy = (yesterday / max) * H;
            return (
              <g key={h}>
                <title>{`${String(h).padStart(2, "0")}:00 — ${t("today")}: ${formatEgp(today, locale)} · ${t("yesterday")}: ${formatEgp(yesterday, locale)}`}</title>
                <rect x={i * W + 4} y={H - yy} width={W - 8} height={yy} className="fill-muted-foreground/25" rx={2} />
                <rect x={i * W + 9} y={H - ty} width={W - 18} height={ty} className={h === currentHour ? "fill-primary/60" : "fill-primary"} rx={2} />
                <text x={i * W + W / 2} y={H + 15} textAnchor="middle" className="fill-muted-foreground text-[10px]">{String(h).padStart(2, "0")}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption className="flex gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-primary" />{t("today")}</span>
        <span className="flex items-center gap-1"><span className="inline-block size-2.5 rounded-sm bg-muted-foreground/25" />{t("yesterday")}</span>
      </figcaption>
    </figure>
  );
}
