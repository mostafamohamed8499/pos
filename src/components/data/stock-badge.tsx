import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";

export type StockStatus = "ok" | "low" | "out";

const styles: Record<StockStatus, string> = {
  ok: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  low: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  out: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
};

export function StockBadge({ status }: { status: StockStatus }) {
  const t = useTranslations("products");
  const label = { ok: t("stockOk"), low: t("stockLow"), out: t("stockOut") }[status];
  return (
    <Badge variant="secondary" className={styles[status]}>
      {label}
    </Badge>
  );
}
