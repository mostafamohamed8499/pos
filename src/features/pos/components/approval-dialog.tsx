"use client";

import { useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { ShieldCheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { MemberRow } from "../offline/db";
import { normalizeNumberInput } from "@/lib/numbers";
import { Keypad } from "./keypad";

export type ApprovalResult = { ok: true } | { ok: false; reason: string };

/**
 * Manager/owner approval: pick the approver, enter their PIN (checked on this till, so it works
 * offline; their key signs the approval). The caller decides what is being approved (a discount
 * above the cashier limit, or resuming another member's held order).
 */
export function ApprovalDialog({
  open,
  approvers,
  description,
  emptyText,
  onSubmit,
  onClose,
  onApproved,
}: {
  open: boolean;
  approvers: MemberRow[];
  /** Shown when nobody can approve (default: no manager has a PIN). */
  emptyText?: string;
  description: string;
  onSubmit: (approverMemberId: string, pin: string) => Promise<ApprovalResult>;
  onClose: () => void;
  onApproved: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm">
        {open && (
          <ApprovalForm
            approvers={approvers}
            description={description}
            emptyText={emptyText}
            onSubmit={onSubmit}
            onClose={onClose}
            onApproved={onApproved}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ApprovalForm({
  approvers,
  description,
  emptyText,
  onSubmit,
  onClose,
  onApproved,
}: {
  approvers: MemberRow[];
  description: string;
  emptyText?: string;
  onSubmit: (approverMemberId: string, pin: string) => Promise<ApprovalResult>;
  onClose: () => void;
  onApproved: () => void;
}) {
  const t = useTranslations("pos.approval");
  const tPos = useTranslations("pos");
  const tRoles = useTranslations("roles");
  const [selected, setSelected] = useState<string | null>(approvers.length === 1 ? approvers[0].memberId : null);
  const [pin, setPin] = useState("");
  const pinRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit() {
    if (!selected || pin.length < 4) return;
    startTransition(async () => {
      const res = await onSubmit(selected, pin);
      if (res.ok) return onApproved();
      setPin("");
      setError(
        ["wrong_pin", "locked", "blocked", "no_key", "not_approver", "no_pin", "too_many_attempts", "not_enrolled", "offline_cap"].includes(res.reason)
          ? res.reason
          : "unexpected",
      );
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

      {approvers.length === 0 ? (
        <p className="text-sm text-destructive">{emptyText ?? t("noApprovers")}</p>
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
        onChange={(e) => setPin(normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 6))}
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
