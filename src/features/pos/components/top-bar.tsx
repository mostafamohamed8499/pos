"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  ArrowRightIcon,
  BanknoteIcon,
  KeyboardIcon,
  LockIcon,
  ReceiptTextIcon,
  SettingsIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { LocaleSwitcher } from "@/components/layout/locale-switcher";
import { SignOutButton } from "@/components/layout/sign-out-button";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import type { PosContext } from "../types";
import { PrinterIndicator } from "./printer-sheet";
import { SyncIndicator } from "./sync-status";

export function PosTopBar({
  pos,
  onReceipts,
  onHelp,
  autoPrint,
  onAutoPrint,
  onSync,
  onPrinter,
  onLock,
  onReturn,
  onCash,
  onNoSale,
  onXReport,
  onCloseShift,
  isDevice = false,
}: {
  pos: PosContext;
  /** A paired till: no sign-out button (a signed-out device could never sign in again). */
  isDevice?: boolean;
  onReceipts: () => void;
  onReturn: () => void;
  onCash: () => void;
  onNoSale: () => void;
  onXReport: () => void;
  onCloseShift: () => void;
  onHelp: () => void;
  autoPrint: boolean;
  onAutoPrint: (value: boolean) => void;
  /** Opens the sync panel (also from the sign-out warning). */
  onSync: () => void;
  /** Opens the printer panel (connect, test page, printouts that failed). */
  onPrinter: () => void;
  /** Locks the till for the next member (PIN). */
  onLock: () => void;
}) {
  const t = useTranslations("pos");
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
      <SyncIndicator onOpen={onSync} />
      <Button variant="ghost" size="sm" onClick={onLock}>
        <LockIcon />
        <span className="max-lg:sr-only">{t("lock.switchUser", { name: pos.user.name ?? "" })}</span>
      </Button>
      <PrinterIndicator onOpen={onPrinter} />
      <label className="flex items-center gap-1.5 text-sm max-sm:hidden">
        <span className="max-lg:sr-only">{t("autoPrint")}</span>
        <Switch checked={autoPrint} onCheckedChange={onAutoPrint} aria-label={t("autoPrint")} />
      </label>
      <Button variant="ghost" size="sm" onClick={onReturn}>
        <Undo2Icon className="rtl:-scale-x-100" />
        <span className="max-md:sr-only">{t("returns.button")}</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm">
            <BanknoteIcon />
            <span className="max-md:sr-only">{t("drawer.menu")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onXReport}>{t("drawer.xReport")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={onCash}>{t("drawer.cash")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={onNoSale}>{t("drawer.noSale")}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onCloseShift}>
            {t("drawer.closeShift")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
      {!isDevice && <SignOutButton labelClassName="max-lg:sr-only" onSyncNow={onSync} />}
    </header>
  );
}

const SHORTCUTS = [
  ["F2 /", "search"],
  ["F9", "pay"],
  ["F4", "park"],
  ["F8", "new"],
  ["F7", "return"],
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
