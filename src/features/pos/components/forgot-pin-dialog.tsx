"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isStrongPin } from "@/features/staff/schemas";
import { normalizeNumberInput } from "@/lib/numbers";
import { resetPinWithPassword } from "../actions";
import type { MemberRow } from "../offline/db";
import { createMemberKey } from "../offline/keys";

/**
 * Forgot PIN, for an owner or manager: their account password (checked by the server with a fresh
 * sign-in) and a new PIN typed twice. Needs the internet.
 */
export function ForgotPinDialog({
  open,
  member,
  needsEmail,
  onClose,
  onReset,
}: {
  open: boolean;
  member: MemberRow;
  /** The person isn't the one signed in on this till, so the till doesn't know their email. */
  needsEmail: boolean;
  onClose: () => void;
  /** The server saved the new PIN: the lock screen sets this till up with it. */
  onReset: (newPin: string) => Promise<void>;
}) {
  const t = useTranslations("pos.lock.forgot");
  const tPos = useTranslations("pos");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const digits = (v: string) => normalizeNumberInput(v).replace(/\D/g, "").slice(0, 6);

  function close() {
    setPassword("");
    setPin("");
    setConfirm("");
    setError(null);
    onClose();
  }

  function submit() {
    setError(null);
    if (!isStrongPin(pin)) return setError("weak_pin");
    if (pin !== confirm) return setError("pin_mismatch");
    if (!navigator.onLine) return setError("offline");
    startTransition(async () => {
      try {
        const made = await createMemberKey(pin);
        const res = await resetPinWithPassword({
          memberId: member.memberId,
          email: needsEmail ? email.trim() : undefined,
          password,
          pin,
          ...made,
        });
        if (!res.ok) {
          setPassword("");
          return setError(res.error);
        }
        const newPin = pin;
        setPassword("");
        setPin("");
        setConfirm("");
        await onReset(newPin);
      } catch {
        setError("offline");
      }
    });
  }

  const ready = password.length > 0 && pin.length === 6 && confirm.length === 6 && (!needsEmail || email.includes("@"));
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description", { name: member.name ?? "" })}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready && !pending) submit();
          }}
        >
          {needsEmail && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="forgot-email">{t("email")}</Label>
              <Input id="forgot-email" type="email" dir="ltr" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="forgot-password">{t("password")}</Label>
            <Input
              id="forgot-password"
              type="password"
              dir="ltr"
              autoFocus={!needsEmail}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="forgot-new-pin">{t("newPin")}</Label>
            <Input
              id="forgot-new-pin"
              type="password"
              inputMode="numeric"
              dir="ltr"
              autoComplete="off"
              value={pin}
              onChange={(e) => setPin(digits(e.target.value))}
              className="text-center tracking-widest"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="forgot-confirm-pin">{t("confirmPin")}</Label>
            <Input
              id="forgot-confirm-pin"
              type="password"
              inputMode="numeric"
              dir="ltr"
              autoComplete="off"
              value={confirm}
              onChange={(e) => setConfirm(digits(e.target.value))}
              className="text-center tracking-widest"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {t.has(`errors.${error}` as "errors.wrong_password") ? t(`errors.${error}` as "errors.wrong_password") : t("errors.unexpected")}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              {tPos("cancel")}
            </Button>
            <Button type="submit" disabled={!ready || pending}>
              {t("submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
