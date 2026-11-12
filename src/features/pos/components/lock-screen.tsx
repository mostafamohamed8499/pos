"use client";

import { useRef, useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { LockIcon, UserIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { devicePepper, type MemberRow, type PosDb } from "../offline/db";
import { setMyPin } from "../actions";
import { ForgotPinDialog } from "./forgot-pin-dialog";
import { rememberKey, verifyPin } from "../offline/identity";
import { createMemberKey, fromBase64, importSigningKey } from "../offline/keys";
import { transport } from "../offline/transport";
import { normalizeNumberInput } from "@/lib/numbers";
import { isStrongPin } from "@/features/staff/schemas";
import { Keypad } from "./keypad";

/**
 * The till is locked: a member picks their name and enters their PIN (checked on this device,
 * works offline). Two first-time cases need the internet:
 * - an owner/manager not yet enrolled on this till: the server checks their PIN and the till keeps
 *   a key that signs only here (their keys are never pulled);
 * - the signed-in user with no PIN yet: they set one (every sale is signed);
 * - a member whose PIN someone else set (new staff, reset): after their PIN they choose a new one
 *   (change_pin_on_till checks the current PIN), so whoever set it can never sell as them.
 */
export function LockScreen({
  db,
  registerId,
  deviceId,
  members,
  sessionMemberId,
  initialMemberId,
  storeName,
  registerName,
  onUnlock,
  onPinSet,
}: {
  db: PosDb;
  registerId: string;
  deviceId: string;
  /** Owners/managers carry their till key (if enrolled here) as `wrapped`. */
  members: MemberRow[];
  sessionMemberId: string | null;
  initialMemberId: string | null;
  storeName: string;
  registerName: string;
  onUnlock: (member: MemberRow) => void;
  /** After a member set their PIN here (pull their new wrapped key). */
  onPinSet?: () => void;
}) {
  const t = useTranslations("pos.lock");
  const tRoles = useTranslations("roles");
  const locale = useLocale() as Locale;
  const isApprover = (m: MemberRow) => m.role === "owner" || m.role === "manager";
  // A member whose PIN someone else set (new, reset, reactivated, role changed) may have no key yet:
  // they come in through the PIN change, online, with their current PIN checked by the server.
  const usable = members.filter((m) => m.wrapped || isApprover(m) || m.mustChange || m.memberId === sessionMemberId);
  const [selected, setSelected] = useState<string | null>(
    initialMemberId && usable.some((m) => m.memberId === initialMemberId) ? initialMemberId : null,
  );
  const [pin, setPin] = useState("");
  // The PIN just accepted, while the member chooses a new one (must_change).
  const [changing, setChanging] = useState<{ oldPin: string; newPin: string | null } | null>(null);
  const [error, setError] = useState<{ reason: string; until?: number } | null>(null);
  const [pending, startTransition] = useTransition();
  const [forgot, setForgot] = useState(false);
  const pinRef = useRef<HTMLInputElement>(null);
  const member = usable.find((m) => m.memberId === selected) ?? null;
  const mode = !member
    ? null
    : changing
      ? "change"
      : member.mustChange
        ? "current"
        : member.wrapped
          ? "unlock"
          : isApprover(member)
            ? "enroll"
            : "setPin";
  const noPin = mode === "setPin";

  /** New PIN typed twice, then saved online; approvers re-enroll on this till with it. */
  function changePin(old: string) {
    if (!member) return;
    setError(null);
    if (!changing?.newPin) {
      if (!isStrongPin(pin)) return setError({ reason: "weak_pin" });
      if (pin === old) return setError({ reason: "same_pin" });
      setChanging({ oldPin: old, newPin: pin });
      setPin("");
      return;
    }
    if (pin !== changing.newPin) {
      setChanging({ oldPin: old, newPin: null });
      setPin("");
      return setError({ reason: "pin_mismatch" });
    }
    const newPin = pin;
    startTransition(async () => {
      if (!navigator.onLine) return setError({ reason: "change_offline" });
      const made = await createMemberKey(newPin);
      const res = await transport.changePinOnTill({ registerId, deviceId, memberId: member.memberId, oldPin: old, newPin, ...made });
      setPin("");
      if (!res.ok) {
        setChanging(null);
        return setError({ reason: res.kind === "network" ? "change_offline" : (res.hint ?? "wrong_pin") });
      }
      if (!res.data.ok || !res.data.key_id) {
        setChanging(null);
        return setError({ reason: res.data.reason ?? "wrong_pin" });
      }
      if (isApprover(member)) {
        // The server has the new PIN and revoked their till keys: forget the local one, then enroll
        // with the new PIN. If that fails, they are a plain "set up this till" member again.
        await db.tillKeys.where("memberId").equals(member.memberId).delete();
        await db.members.update(member.memberId, { mustChange: false });
        setChanging(null);
        onPinSet?.();
        const bound = await createMemberKey(newPin, undefined, await devicePepper(db));
        const enrolled = await transport.enrollTillKey({ registerId, deviceId, memberId: member.memberId, pin: newPin, ...bound });
        if (!enrolled.ok) return setError({ reason: enrolled.kind === "network" ? "offline" : (enrolled.hint ?? "offline") });
        if (!enrolled.data.ok || !enrolled.data.key_id) return setError({ reason: enrolled.data.reason ?? "wrong_pin" });
        await db.tillKeys.put({ memberId: member.memberId, keyId: enrolled.data.key_id, wrapped: bound.wrapped });
        await db.members.update(member.memberId, { mustChange: false, keyId: enrolled.data.key_id, wrapped: bound.wrapped });
        rememberKey(member.memberId, await importSigningKey(fromBase64(bound.secret)), enrolled.data.key_id);
      } else {
        await db.members.update(member.memberId, { mustChange: false, keyId: res.data.key_id, wrapped: made.wrapped });
        rememberKey(member.memberId, await importSigningKey(fromBase64(made.secret)), res.data.key_id);
      }
      setChanging(null);
      onPinSet?.();
      onUnlock({ ...member, mustChange: false });
    });
  }

  function submit() {
    if (!member || pin.length < 4) return;
    if (mode === "change") return changePin(changing!.oldPin);
    if (mode === "current") {
      // Their current PIN, checked by the server with the new one (change_pin_on_till).
      if (!navigator.onLine) return setError({ reason: "change_offline" });
      setError(null);
      setChanging({ oldPin: pin, newPin: null });
      setPin("");
      return;
    }
    if (mode === "enroll") {
      startTransition(async () => {
        if (!navigator.onLine) return setError({ reason: "offline" });
        if (pin.length !== 6) return setError({ reason: "pin_too_short" });
        // Bound to this browser: the wrapped copy is useless anywhere else (keys.ts).
        const made = await createMemberKey(pin, undefined, await devicePepper(db));
        const res = await transport.enrollTillKey({ registerId, deviceId, memberId: member.memberId, pin, ...made });
        setPin("");
        if (!res.ok) return setError({ reason: res.kind === "network" ? "offline" : (res.hint ?? "wrong_pin") });
        if (!res.data.ok || !res.data.key_id) return setError({ reason: res.data.reason ?? "wrong_pin" });
        await db.tillKeys.put({ memberId: member.memberId, keyId: res.data.key_id, wrapped: made.wrapped });
        rememberKey(member.memberId, await importSigningKey(fromBase64(made.secret)), res.data.key_id);
        onUnlock(member);
      });
      return;
    }
    if (noPin) {
      startTransition(async () => {
        if (!navigator.onLine) return setError({ reason: "offline" });
        if (pin.length !== 6) return setError({ reason: "weak_pin" });
        const made = await createMemberKey(pin);
        const res = await setMyPin({ pin, ...made });
        setPin("");
        if (!res.ok) return setError({ reason: res.fieldErrors?.pin ? "weak_pin" : "offline" });
        rememberKey(member.memberId, await importSigningKey(fromBase64(made.secret)), res.data.keyId);
        onPinSet?.();
        onUnlock(member);
      });
      return;
    }
    startTransition(async () => {
      const res = await verifyPin(db, member, pin, { keep: true });
      setPin("");
      if (res.ok) return onUnlock(member);
      setError({ reason: res.reason, until: res.lockedUntil });
    });
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LockIcon className="size-5" />
            {t("title")}
          </CardTitle>
          <CardDescription>{t("description", { store: storeName, register: registerName })}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {usable.length === 0 ? (
              <p className="text-sm text-destructive">{t("noMembers")}</p>
            ) : (
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("who")}>
                {usable.map((m) => (
                  <Button
                    key={m.memberId}
                    type="button"
                    role="radio"
                    aria-checked={selected === m.memberId}
                    variant={selected === m.memberId ? "default" : "outline"}
                    className="h-12"
                    onClick={() => {
                      setSelected(m.memberId);
                      setForgot(false);
                      setChanging(null);
                      setError(null);
                      setPin("");
                      pinRef.current?.focus();
                    }}
                  >
                    <UserIcon />
                    {m.name ?? tRoles(m.role)}
                  </Button>
                ))}
              </div>
            )}
            {mode === "setPin" && (
              <div>
                <p className="font-medium">{t("setPinTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("setPinDescription")}</p>
              </div>
            )}
            {mode === "current" && (
              <div>
                <p className="font-medium">{t("currentPinTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("changePinDescription")}</p>
              </div>
            )}
            {mode === "change" && (
              <div>
                <p className="font-medium">{changing?.newPin ? t("changePinConfirm") : t("changePinTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("changePinDescription")}</p>
              </div>
            )}
            {mode === "enroll" && (
              <div>
                <p className="font-medium">{t("enrollTitle")}</p>
                <p className="text-sm text-muted-foreground">{t("enrollDescription")}</p>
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
              disabled={!member}
              onChange={(e) => setPin(normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 6))}
              className="h-12 text-center text-2xl tracking-widest"
            />
            <Keypad
              value={pin}
              onChange={(v) => {
                setPin(v.replace(/\D/g, "").slice(0, 6));
                pinRef.current?.focus();
              }}
              decimal={false}
              maxLength={6}
            />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error.reason === "locked" && error.until
                  ? t("errors.lockedUntil", { time: formatDateTime(new Date(error.until).toISOString(), locale, { timeStyle: "short" }) })
                  : t.has(`errors.${error.reason}` as "errors.wrong_pin")
                    ? t(`errors.${error.reason}` as "errors.wrong_pin")
                    : t("errors.unexpected")}
              </p>
            )}
            <Button type="submit" size="lg" className="h-12" disabled={!member || pending || pin.length < (mode === "change" ? 6 : 4)}>
              {mode === "setPin" ? t("setPin") : mode === "enroll" ? t("enroll") : mode === "change" ? t("changePin") : t("unlock")}
            </Button>
            {member && (mode === "unlock" || mode === "enroll" || mode === "current") && (
              <Button type="button" variant="link" className="self-center" onClick={() => setForgot(true)}>
                {t("forgot.link")}
              </Button>
            )}
            {/* Cashiers have no password path: a manager resets their PIN from Staff. */}
            {member && forgot && !isApprover(member) && (
              <p role="status" className="rounded-md border bg-muted p-3 text-sm">
                {t("forgot.askManager")}
              </p>
            )}
          </form>
        </CardContent>
      </Card>
      {member && isApprover(member) && (
        <ForgotPinDialog
          open={forgot}
          member={member}
          needsEmail={member.memberId !== sessionMemberId}
          onClose={() => setForgot(false)}
          onReset={async (newPin) => {
            // The server revoked every key of this member: drop the local ones and the local lockout,
            // then enroll this till with the new PIN.
            await db.tillKeys.where("memberId").equals(member.memberId).delete();
            await db.pinThrottle.delete(member.memberId);
            await db.members.update(member.memberId, { mustChange: false });
            setChanging(null);
            setPin("");
            setError(null);
            onPinSet?.();
            const bound = await createMemberKey(newPin, undefined, await devicePepper(db));
            const enrolled = await transport.enrollTillKey({ registerId, deviceId, memberId: member.memberId, pin: newPin, ...bound });
            setForgot(false);
            // The PIN is reset either way; if this till couldn't be set up now, they enter the new PIN here.
            if (!enrolled.ok) return setError({ reason: enrolled.kind === "network" ? "offline" : (enrolled.hint ?? "offline") });
            if (!enrolled.data.ok || !enrolled.data.key_id) return setError({ reason: enrolled.data.reason ?? "unexpected" });
            await db.tillKeys.put({ memberId: member.memberId, keyId: enrolled.data.key_id, wrapped: bound.wrapped });
            await db.members.update(member.memberId, { mustChange: false, keyId: enrolled.data.key_id, wrapped: bound.wrapped });
            rememberKey(member.memberId, await importSigningKey(fromBase64(bound.secret)), enrolled.data.key_id);
            onUnlock({ ...member, mustChange: false });
          }}
        />
      )}
    </div>
  );
}
