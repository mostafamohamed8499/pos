"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { PrinterIcon } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDirection } from "@/components/ui/direction";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useLive } from "../offline/hooks";
import { useTill } from "../offline/till-context";
import { useUsbState } from "../receipt/printer";

/** Top bar: the printer's state at a glance, and how many printouts are waiting. */
export function PrinterIndicator({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations("pos.printer");
  const locale = useLocale() as Locale;
  const { db, printing } = useTill();
  const usb = useUsbState(printing.usb);
  const queued = useLive(() => db.printJobs.count(), [db], 0);
  const label = !usb.selected ? t("browser") : usb.connected ? t("connected") : t("notConnected");
  return (
    <Button variant="ghost" size="sm" onClick={onOpen} aria-label={t("title")} className="gap-1.5" data-printer-state={!usb.selected ? "browser" : usb.connected ? "connected" : "off"}>
      <PrinterIcon className={cn(usb.selected && (usb.connected ? "text-emerald-600" : "text-amber-600"))} />
      <span className="max-xl:sr-only">{label}</span>
      {queued > 0 && <Badge variant="destructive">{formatNumber(queued, locale)}</Badge>}
    </Button>
  );
}

/** The printer on this till: connect it, test it, and print what it missed. */
export function PrinterSheet({ open, onClose, onTestDrawer }: { open: boolean; onClose: () => void; onTestDrawer: () => void }) {
  const t = useTranslations("pos.printer");
  const locale = useLocale() as Locale;
  const dir = useDirection();
  const { db, config, printing } = useTill();
  const { manager, settings, supported } = printing;
  const usb = useUsbState(printing.usb);
  const jobs = useLive(() => db.printJobs.orderBy("createdAt").toArray(), [db], []);
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  }

  async function connect(anyDevice: boolean) {
    const result = await printing.usb.choose(anyDevice);
    if (result === "connected") toast.success(t("connectedToast"));
    else if (result === "failed") toast.error(t("connectFailed"), { description: t("connectFailedHint"), duration: 15_000 });
  }

  function testPage() {
    return manager.print({
      kind: "test",
      data: { orgName: config.org.name, storeName: config.store.name, registerName: config.register.name, at: new Date().toISOString() },
    });
  }

  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={dir === "rtl" ? "left" : "right"} className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <section className="flex flex-col gap-2 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium">{usb.selected ? (usb.name ?? "USB") : t("browser")}</div>
                <div className={cn("text-sm", usb.selected && !usb.connected ? "text-amber-600" : "text-muted-foreground")}>
                  {!usb.selected ? t("browserHint") : usb.connected ? t("connected") : t("notConnectedHint")}
                </div>
              </div>
              <Badge variant="outline">{t("paper", { mm: String(settings.paperWidth) })}</Badge>
            </div>
            {!supported ? (
              <p className="text-sm text-muted-foreground">{t("unsupported")}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => void run(() => connect(false))}>
                  {usb.selected ? t("change") : t("connect")}
                </Button>
                {usb.selected && !usb.connected && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => printing.usb.reconnect())}>
                    {t("reconnect")}
                  </Button>
                )}
                {usb.selected && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => printing.usb.forget())}>
                    {t("disconnect")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => connect(true))}>
                  {t("showAll")}
                </Button>
              </div>
            )}
            <div className="flex flex-wrap gap-2 border-t pt-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(testPage)}>
                {t("testPage")}
              </Button>
              {usb.selected && settings.drawerEnabled && (
                <Button size="sm" variant="outline" disabled={busy} onClick={onTestDrawer}>
                  {t("testDrawer")}
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t("settingsHint")}</p>
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="font-medium">{t("queueTitle", { count: formatNumber(jobs.length, locale) })}</h3>
              {jobs.length > 1 && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => manager.retryAll())}>
                  {t("retryAll")}
                </Button>
              )}
            </div>
            {jobs.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("queueEmpty")}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {jobs.map((j) => (
                  <li key={j.id} className="rounded-lg border p-3" data-print-job={j.kind}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-medium">
                          {t(`kinds.${j.kind}`)}
                          {j.label && (
                            <span dir="ltr" className="ms-1.5 font-mono text-sm">
                              {j.label}
                            </span>
                          )}
                        </div>
                        <div className="text-sm text-muted-foreground">
                          {formatDateTime(j.createdAt, locale, { dateStyle: "short", timeStyle: "short" })} · {t(`reasons.${j.reason}`)}
                        </div>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button size="sm" disabled={busy} onClick={() => void run(() => manager.retry(j.id))}>
                        {t("retry")}
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => manager.printWithBrowser(j.id))}>
                        {t("viaBrowser")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => manager.dismiss(j.id))}>
                        {t("dismiss")}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
