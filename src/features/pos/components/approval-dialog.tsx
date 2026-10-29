"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { ShieldCheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { listApprovers, type Approver } from "../api";
import { Keypad } from "./keypad";

export type ApprovalResult = { ok: true; approvalId?: string } | { ok: false; reason: string };

/**
 * Manager/owner approval: pick the approver, enter their PIN. The caller decides what is being
 * approved (a discount above the cashier limit, or resuming another cashier's held order).
 */
export function ApprovalDialog({
  open,
  storeId,
  description,
  onSubmit,
  onClose,
  onApproved,
}: {
  open: boolean;
  storeId: string;
  description: string;
  onSubmit: (approverMemberId: string, pin: string) => Promise<ApprovalResult>;
  onClose: () => void;
  onApproved: (approvalId: string | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">
        {open && (
          <ApprovalForm storeId={storeId} description={description} onSubmit={onSubmit} onClose={onClose} onApproved={onApproved} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ApprovalForm({
  storeId,
  description,
  onSubmit,
  onClose,
  onApproved,
}: {
  storeId: string;
  description: string;
  onSubmit: (approverMemberId: string, pin: string) => Promise<ApprovalResult>;
  onClose: () => void;
  onApproved: (approvalId: string | null) => void;
}) {
  const t = useTranslations("pos.approval");
  const tPos = useTranslations("pos");
  const tRoles = useTranslations("roles");
  const [approvers, setApprovers] = useState<Approver[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const pinRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let live = true;
    listApprovers(storeId)
      .then((list) => {
        if (!live) return;
        setApprovers(list);
        if (list.length === 1) setSelected(list[0].memberId);
      })
      .catch(() => live && setApprovers([]));
    return () => {
      live = false;
    };
  }, [storeId]);

  function submit() {
    if (!selected || pin.length < 4) return;
    startTransition(async () => {
      const res = await onSubmit(selected, pin);
      if (res.ok) return onApproved(res.approvalId ?? null);
      setPin("");
      setError(["wrong_pin", "locked", "no_pin", "not_approver", "too_many_attempts"].includes(res.reason) ? res.reason : "network");
    });
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <ShieldCheckIcon className="size-5" />
          {t("title")}
        </DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>

      {approvers === null ? (
        <p className="text-sm text-muted-foreground">{tPos("loading")}</p>
      ) : approvers.length === 0 ? (
        <p className="text-sm text-destructive">{t("noApprovers")}</p>
      ) : (
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("approver")}>
          {approvers.map((a) => (
            <Button
              key={a.memberId}
              type="button"
              role="radio"
              aria-checked={selected === a.memberId}
              variant={selected === a.memberId ? "default" : "outline"}
              className="h-11"
              onClick={() => {
                setSelected(a.memberId);
                setError(null);
              }}
            >
              {a.name ?? tRoles(a.role)}
            </Button>
          ))}
        </div>
      )}

      <Input
        ref={pinRef}
        autoFocus
        type="password"
        inputMode="numeric"
        autoComplete="off"
        dir="ltr"
        placeholder={t("pin")}
        aria-label={t("pin")}
        value={pin}
        onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
        className="h-12 text-center text-2xl tracking-widest"
      />
      <Keypad
        value={pin}
        onChange={(v) => {
          setPin(v.replace(/\D/g, "").slice(0, 6));
          pinRef.current?.focus(); // keep a physical keyboard typing into the PIN
        }}
        decimal={false}
        maxLength={6}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t(`errors.${error}` as "errors.wrong_pin")}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {tPos("cancel")}
        </Button>
        <Button type="submit" disabled={!selected || pin.length < 4 || pending}>
          {t("approve")}
        </Button>
      </DialogFooter>
    </form>
  );
}
