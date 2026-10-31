"use client";

import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp, parseEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import { compactBreakdown, countedCash, EGP_DENOMINATIONS, varianceNeedsApproval, type CashBreakdown } from "@/lib/shift-math";
import type { ClosedShiftRow } from "../offline/db";
import { queueCloseShift } from "../offline/outbox";
import { localShiftTotals, type LocalShiftTotals } from "../offline/shift-totals";
import { useTill } from "../offline/till-context";
import { useApprovalGate } from "./approval-gate";

type Step = "count" | "terminal" | "mismatch";

const TERMINAL_METHODS = ["card", "instapay", "wallet"] as const;

/**
 * Blind count: the member counts the drawer by note and coin without ever seeing the expected
 * amount. A count off by more than the org's threshold asks for a recount, then an owner/manager
 * PIN, or closes as "pending" for a manager to approve on /shifts. The Z-report follows.
 */
export function CloseShiftDialog({
  open,
  cashierName,
  onClose,
  onClosed,
}: {
  open: boolean;
  cashierName: string | null;
  onClose: () => void;
  onClosed: (row: ClosedShiftRow, totals: LocalShiftTotals) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-lg">
        {open && <CloseShiftForm cashierName={cashierName} onClose={onClose} onClosed={onClosed} />}
      </DialogContent>
    </Dialog>
  );
}

function CloseShiftForm({
  cashierName,
  onClose,
  onClosed,
}: {
  cashierName: string | null;
  onClose: () => void;
  onClosed: (row: ClosedShiftRow, totals: LocalShiftTotals) => void;
}) {
  const t = useTranslations("pos.closeShift");
  const tPay = useTranslations("pos.methods");
  const tPos = useTranslations("pos");
  const tErrors = useTranslations("pos.errors");
  const locale = useLocale() as Locale;
  const till = useTill();
  const { db, config, engine } = till;
  const gate = useApprovalGate();
  const [step, setStep] = useState<Step>("count");
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [terminal, setTerminal] = useState<Record<string, string>>({});
  const [attempts, setAttempts] = useState(0);
  const [system, setSystem] = useState<LocalShiftTotals | null>(null);
  const [busy, setBusy] = useState(false);
  // One key for this close: an approval signed for it covers this count only.
  const closeUuid = useMemo(() => crypto.randomUUID(), []);

  const breakdown: CashBreakdown = Object.fromEntries(
    EGP_DENOMINATIONS.map((d) => [String(d), Number(counts[String(d)] || 0)]),
  );
  const counted = countedCash(breakdown);
  const shift = config.shift!;

  async function toTerminal() {
    setSystem(await localShiftTotals(db, shift));
    setStep("terminal");
  }

  async function submit(approval: Parameters<typeof queueCloseShift>[1]["approval"], leavePending: boolean) {
    if (counted === null || !system) return;
    setBusy(true);
    try {
      const terminalTotals = Object.fromEntries(
        TERMINAL_METHODS.flatMap((m) => {
          const v = terminal[m] ? parseEgp(terminal[m]) : null;
          return v === null ? [] : [[m, v]];
        }),
      );
      const row = await queueCloseShift(db, {
        config,
        deviceId: till.deviceId,
        actor: till.actor,
        sessionMemberId: till.sessionMemberId,
        breakdown: compactBreakdown(breakdown),
        terminalTotals: Object.keys(terminalTotals).length ? terminalTotals : null,
        expected: system.expected,
        approval,
        closeUuid,
        offline: !navigator.onLine || !engine.state.online,
        cashierName,
      });
      const closed = { ...row, pendingApproval: leavePending };
      if (leavePending) await db.closedShifts.put(closed);
      engine.kick();
      onClosed(closed, system);
    } catch {
      toast.error(tErrors("storage_failed"));
      setBusy(false);
    }
  }

  async function close() {
    if (!system || counted === null) return;
    const variance = counted - system.expected;
    if (!varianceNeedsApproval(variance, config.org.shiftVarianceThreshold)) return submit(null, false);
    // Never say by how much: count again first, then a manager decides.
    setStep("mismatch");
  }

  async function approve() {
    if (!system || counted === null) return;
    const amount = Math.abs(counted - system.expected);
    const res = await gate.request({ keys: ["variance"], subject: closeUuid, amount, description: t("approvalDescription") });
    if (res?.variance) await submit(res.variance, false);
  }

  return (
    <div className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{t("title", { name: cashierName ?? "—" })}</DialogTitle>
        <DialogDescription>
          {t("opened", { time: formatDateTime(shift.openedAt, locale, { dateStyle: "short", timeStyle: "short" }) })}
        </DialogDescription>
      </DialogHeader>

      {step === "count" && (
        <>
          <p className="text-sm text-muted-foreground">{t("countHint")}</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {EGP_DENOMINATIONS.map((d) => {
              const n = Number(counts[String(d)] || 0);
              return (
                <label key={d} className="flex items-center gap-2 rounded-lg border p-2">
                  <span className="w-16 shrink-0 text-sm font-medium">
                    {formatNumber(d / 100, locale, { maximumFractionDigits: 2 })} {t("egp")}
                  </span>
                  <Input
                    inputMode="numeric"
                    dir="ltr"
                    className="h-10 text-center"
                    aria-label={t("countOf", { value: formatNumber(d / 100, locale, { maximumFractionDigits: 2 }) })}
                    value={counts[String(d)] ?? ""}
                    onChange={(e) =>
                      setCounts({ ...counts, [String(d)]: normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 5) })
                    }
                  />
                  <span className="sr-only">{formatEgp(n * d, locale)}</span>
                </label>
              );
            })}
          </div>
          <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3 text-lg font-semibold">
            <span>{t("counted")}</span>
            <span>{formatEgp(counted ?? 0, locale)}</span>
          </div>
          <p className="text-xs text-muted-foreground">{t("blind")}</p>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {tPos("cancel")}
            </Button>
            <Button onClick={() => void toTerminal()} disabled={counted === null}>
              {t("next")}
            </Button>
          </DialogFooter>
        </>
      )}

      {step === "terminal" && system && (
        <>
          <p className="text-sm text-muted-foreground">{t("terminalHint")}</p>
          <div className="grid grid-cols-[1fr_auto_8rem] items-center gap-2 text-sm">
            <span />
            <span className="font-medium">{t("system")}</span>
            <span className="font-medium">{t("terminal")}</span>
            {TERMINAL_METHODS.map((m) => {
              const sys = (system.salesByMethod[m] ?? 0) - (system.refundsByMethod[m] ?? 0);
              const typed = terminal[m] ? parseEgp(terminal[m]) : null;
              return (
                <div key={m} className="contents">
                  <span>{tPay(m)}</span>
                  <span className={typed !== null && typed !== sys ? "font-semibold text-destructive" : ""}>{formatEgp(sys, locale)}</span>
                  <Input
                    inputMode="decimal"
                    dir="ltr"
                    className="h-9"
                    aria-label={t("terminalOf", { method: tPay(m) })}
                    value={terminal[m] ?? ""}
                    onChange={(e) => setTerminal({ ...terminal, [m]: e.target.value })}
                  />
                </div>
              );
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setStep("count")}>
              {t("back")}
            </Button>
            <Button onClick={() => void close()} disabled={busy}>
              {t("close")}
            </Button>
          </DialogFooter>
        </>
      )}

      {step === "mismatch" && (
        <>
          <p role="alert" className="font-medium text-destructive">
            {attempts === 0 ? t("mismatchRecount") : t("mismatchManager")}
          </p>
          <DialogFooter className="flex-wrap gap-2">
            {attempts === 0 ? (
              <Button
                onClick={() => {
                  setAttempts(1);
                  setCounts({});
                  setStep("count");
                }}
              >
                {t("recount")}
              </Button>
            ) : (
              <>
                <Button variant="outline" disabled={busy} onClick={() => void submit(null, true)}>
                  {t("leavePending")}
                </Button>
                <Button disabled={busy} onClick={() => void approve()}>
                  {t("managerPin")}
                </Button>
              </>
            )}
          </DialogFooter>
        </>
      )}
      {gate.element}
    </div>
  );
}
