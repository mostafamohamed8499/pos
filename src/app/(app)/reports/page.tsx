import Link from "next/link";
import { getTranslations } from "next-intl/server";
import {
  BanknoteIcon, BoxesIcon, FolderTreeIcon, PackageIcon, PercentIcon, ReceiptIcon, RotateCcwIcon, ScaleIcon,
  ShuffleIcon, TrendingUpIcon, UserRoundIcon, UsersIcon, type LucideIcon,
} from "lucide-react";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ReportKey } from "@/features/reports/builders";
import { requireEditor } from "@/lib/auth";

const GROUPS: Array<{ id: "sales" | "stock" | "people"; items: Array<[ReportKey, LucideIcon]> }> = [
  { id: "sales", items: [["sales", TrendingUpIcon], ["products", PackageIcon], ["categories", FolderTreeIcon],
    ["payments", BanknoteIcon], ["discounts", PercentIcon], ["returns", RotateCcwIcon], ["taxes", ScaleIcon]] },
  { id: "people", items: [["cashiers", UserRoundIcon], ["shifts", ReceiptIcon], ["customers", UsersIcon]] },
  { id: "stock", items: [["stock", BoxesIcon], ["movements", ShuffleIcon]] },
];

export default async function ReportsPage() {
  await requireEditor();
  const t = await getTranslations("reports");
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      {GROUPS.map((g) => (
        <section key={g.id} className="flex flex-col gap-3">
          <h2 className="text-lg font-medium">{t(`sections.${g.id}`)}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {g.items.map(([key, Icon]) => (
              <Link key={key} href={`/reports/${key}`} className="rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                <Card className="h-full transition-colors hover:bg-muted/50">
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2"><Icon className="size-4 text-muted-foreground" />{t(`titles.${key}`)}</CardTitle>
                    <CardDescription>{t(`about.${key}`)}</CardDescription>
                  </CardHeader>
                </Card>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
