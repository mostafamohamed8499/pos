"use client";

import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CameraIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resizeImage } from "@/features/catalog/images";
import type { Locale } from "@/i18n/config";
import { formatEgp, parseEgp } from "@/lib/money";
import type { CashMovementRow } from "../offline/db";
import type { CashSlipData } from "../receipt/cash-slip-view";
import { queueCashMovement } from "../offline/outbox";
import { useTill } from "../offline/till-context";
import { useApprovalGate, useCan } from "./approval-gate";

const KINDS: CashMovementRow["kind"][] = ["pay_in", "pay_out", "expense"];
const PRESETS = ["float", "supplier", "transport", "cleaning", "bank"] as const;

/** Pay-in, pay-out or petty expense from the drawer: reason, optional receipt photo, PIN above the limit. */
export function CashMovementDialog({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  /** The movement is recorded: its slip, for the printer. */
  onSaved: (slip: CashSlipData) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">{open && <CashMovementForm onClose={onClose} onSaved={onSaved} />}</DialogContent>
    </Dialog>
  );
}

function CashMovementForm({ onClose, onSaved }: { onClose: () => void; onSaved: (slip: CashSlipData) => void }) {
  const t = useTranslations("pos.cash");
  const tPos = useTranslations("pos");
  const tErrors = useTranslations("pos.errors");
  const locale = useLocale() as Locale;
  const till = useTill();
  const can = useCan();
  const gate = useApprovalGate();
  const [kind, setKind] = useState<CashMovementRow["kind"]>("pay_out");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [busy, setBusy] = useState(false);
  const clientUuid = useMemo(() => crypto.randomUUID(), []);
  const amount = parseEgp(text);
  const valid = amount !== null && amount > 0 && reason.trim().length > 0 && reason.trim().length <= 200;
  const level = can("cash_movement", amount ?? 0);

  async function save() {
    if (!valid || amount === null) return;
    if (level === "deny") return toast.error(tErrors("not_permitted"));
    let approval = null;
    if (level === "approve") {
      const res = await gate.request({
        keys: ["cash_movement"],
        subject: clientUuid,
        amount,
        description: t("approvalDescription", { amount: formatEgp(amount, locale) }),
      });
      if (!res?.cash_movement) return;
      approval = res.cash_movement;
    }
    setBusy(true);
    try {
      await queueCashMovement(till.db, {
        config: till.config,
        deviceId: till.deviceId,
        actor: till.actor,
        sessionMemberId: till.sessionMemberId,
        kind,
        amount,
        reason,
        photo,
        approval,
        clientUuid,
        offline: !navigator.onLine || !till.engine.state.online,
      });
    } catch {
      setBusy(false);
      return toast.error(tErrors("storage_failed"));
    }
    till.engine.kick();
    onSaved({
      orgName: till.config.org.name,
      storeName: till.config.store.name,
      registerName: till.config.register.name,
      kind,
      amount,
      reason: reason.trim(),
      memberName: till.actor.name,
      approverName: approval?.approverName ?? null,
      at: new Date().toISOString(),
      ref: clientUuid,
    });
    onClose();
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("title")}</DialogTitle>
        <DialogDescription>{t("description")}</DialogDescription>
      </DialogHeader>
      <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t("kind")}>
        {KINDS.map((k) => (
          <Button key={k} type="button" role="radio" aria-checked={kind === k} variant={kind === k ? "default" : "outline"} onClick={() => setKind(k)}>
            {t(`kinds.${k}`)}
          </Button>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cash-amount">{t("amount")}</Label>
        <Input id="cash-amount" inputMode="decimal" dir="ltr" autoFocus value={text} onChange={(e) => setText(e.target.value)} className="h-12 text-center text-2xl" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cash-reason">{t("reason")}</Label>
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <Button key={p} type="button" size="sm" variant="secondary" onClick={() => setReason(t(`presets.${p}`))}>
              {t(`presets.${p}`)}
            </Button>
          ))}
        </div>
        <Input id="cash-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <CameraIcon className="size-4" />
        <span>{photo ? t("photoAdded") : t("photo")}</span>
        <input
          type="file"
          accept="image/*"
          capture="environment"
          className="sr-only"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            try {
              setPhoto(await resizeImage(file, 1200));
            } catch {
              toast.error(t("photoFailed"));
            }
          }}
        />
      </label>
      {level === "approve" && amount !== null && <p className="text-sm text-muted-foreground">{t("needsApproval")}</p>}
      {level === "deny" && <p className="text-sm text-destructive">{tErrors("not_permitted")}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {tPos("cancel")}
        </Button>
        <Button type="submit" disabled={!valid || busy || level === "deny"}>
          {t("save")}
        </Button>
      </DialogFooter>
      {gate.element}
    </form>
  );
}
