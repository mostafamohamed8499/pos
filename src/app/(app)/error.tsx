"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

// The back office's error boundary: a report or the dashboard that fails (a refused or slow query) keeps the
// sidebar and offers a retry instead of the bare error page.
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useTranslations("reports.error");
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <div role="alert" className="mx-auto flex max-w-lg flex-col items-start gap-3 rounded-lg border p-6">
      <h1 className="flex items-center gap-2 text-lg font-semibold">
        <TriangleAlertIcon className="size-5 text-destructive" />
        {t("title")}
      </h1>
      <p className="text-sm text-muted-foreground">{t("description")}</p>
      <Button variant="outline" onClick={() => retry()}>{t("retry")}</Button>
    </div>
  );
}
