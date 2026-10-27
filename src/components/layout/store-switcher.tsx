"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { StoreIcon } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { setActiveStore } from "@/features/app-shell/actions";
import type { StoreSummary } from "@/lib/auth";

export function StoreSwitcher({ stores, activeId }: { stores: StoreSummary[]; activeId: string | null }) {
  const t = useTranslations("store");
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  if (stores.length === 0) {
    return <span className="text-sm text-muted-foreground">{t("noStores")}</span>;
  }

  if (stores.length === 1) {
    return (
      <span className="flex items-center gap-2 text-sm">
        <StoreIcon className="size-4 text-muted-foreground" />
        {stores[0].name}
      </span>
    );
  }

  return (
    <Select
      value={activeId ?? undefined}
      disabled={pending}
      onValueChange={(id) =>
        startTransition(async () => {
          await setActiveStore(id);
          router.refresh();
        })
      }
    >
      <SelectTrigger size="sm" aria-label={t("switch")} className="min-w-40">
        <StoreIcon />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {stores.map((s) => (
          <SelectItem key={s.id} value={s.id}>
            {s.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
