"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { ArrowRightIcon, KeyboardIcon, LogOutIcon, PrinterIcon, ReceiptTextIcon, SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { LocaleSwitcher } from "@/components/layout/locale-switcher";
import { signOut } from "@/features/auth/actions";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import type { PosContext } from "../types";

export function PosTopBar({
  pos,
  onReceipts,
  onHelp,
  autoPrint,
  onAutoPrint,
  onSignOut,
}: {
  pos: PosContext;
  onReceipts: () => void;
  onHelp: () => void;
  autoPrint: boolean;
  onAutoPrint: (value: boolean) => void;
  /** Runs before sign-out (parks the open cart under its owner). */
  onSignOut: () => void;
}) {
  const t = useTranslations("pos");
  const tCommon = useTranslations("common");
  const locale = useLocale() as Locale;
  return (
    <header className="flex items-center gap-2 border-b px-2 py-1.5">
      <Button variant="ghost" size="sm" asChild>
        <Link href="/">
          {/* Points "back" toward the start side in both directions. */}
          <ArrowRightIcon className="ltr:rotate-180" />
          <span className="max-md:sr-only">{t("dashboard")}</span>
        </Link>
      </Button>
      <div className="min-w-0 flex-1 truncate text-sm">
        <span className="font-semibold">{pos.store.name}</span>
        <span className="text-muted-foreground"> · {pos.register.name}</span>
        <span className="text-muted-foreground max-sm:hidden">
          {" · "}
          {t("shiftBy", {
            name: pos.shift.openedByName ?? "—",
            time: formatDateTime(pos.shift.openedAt, locale, { timeStyle: "short" }),
          })}
        </span>
      </div>
      <label className="flex items-center gap-1.5 text-sm max-sm:hidden">
        <PrinterIcon className="size-4 text-muted-foreground" />
        <span className="max-lg:sr-only">{t("autoPrint")}</span>
        <Switch checked={autoPrint} onCheckedChange={onAutoPrint} aria-label={t("autoPrint")} />
      </label>
      <Button variant="ghost" size="sm" onClick={onReceipts}>
        <ReceiptTextIcon />
        <span className="max-md:sr-only">{t("receipts.title")}</span>
      </Button>
      <Button variant="ghost" size="icon" onClick={onHelp} aria-label={t("shortcuts.title")} className="max-md:hidden">
        <KeyboardIcon />
      </Button>
      <Button variant="ghost" size="icon" asChild aria-label={t("changeRegister")}>
        <Link href="/sell/setup">
          <SettingsIcon />
        </Link>
      </Button>
      <LocaleSwitcher />
      <form action={signOut} onSubmit={onSignOut}>
        <Button type="submit" variant="ghost" size="sm">
          <LogOutIcon className="rtl:-scale-x-100" />
          <span className="max-lg:sr-only">{tCommon("signOut")}</span>
        </Button>
      </form>
    </header>
  );
}

const SHORTCUTS = [
  ["F2 /", "search"],
  ["F9", "pay"],
  ["F4", "park"],
  ["F8", "new"],
  ["↑ ↓", "select"],
  ["+ −", "quantity"],
  ["Enter", "edit"],
  ["Delete", "remove"],
  ["Esc", "close"],
] as const;

export function ShortcutsHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations("pos.shortcuts");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("scanner")}</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          {SHORTCUTS.map(([keys, label]) => (
            <div key={label} className="contents">
              <dt>
                <kbd dir="ltr" className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">
                  {keys}
                </kbd>
              </dt>
              <dd>{t(label)}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
