"use client";

import { useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { retryEmail } from "../actions";

export function EmailRetryButton({ id }: { id: string }) {
  const t = useTranslations("admin.emails");
  const tErr = useTranslations("admin.errors");
  const [pending, startTransition] = useTransition();
  return (
    <Button size="sm" variant="outline" disabled={pending}
      onClick={() => startTransition(async () => {
        const res = await retryEmail(id);
        if (!res.ok) return void toast.error(tErr((res.error ?? "unexpectedError") as "forbidden"));
        toast.success(t("done"));
      })}>
      {t("retry")}
    </Button>
  );
}
