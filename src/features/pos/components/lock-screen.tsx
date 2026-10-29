"use client";

import { useRef, useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import { LockIcon, UserIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import type { MemberRow, PosDb } from "../offline/db";
import { verifyPin } from "../offline/identity";
import { Keypad } from "./keypad";

/**
 * The till is locked: a member picks their name and enters their PIN (checked on this device,
 * works offline). The signed-in user without a PIN yet may continue without one.
 */
export function LockScreen({
  db,
  members,
  sessionMemberId,
  initialMemberId,
  storeName,
  registerName,
  onUnlock,
}: {
  db: PosDb;
  members: MemberRow[];
  sessionMemberId: string | null;
  initialMemberId: string | null;
  storeName: string;
  registerName: string;
  onUnlock: (member: MemberRow) => void;
}) {
  const t = useTranslations("pos.lock");
  const tRoles = useTranslations("roles");
  const locale = useLocale() as Locale;
  const usable = members.filter((m) => m.wrapped || m.memberId === sessionMemberId);
  const [selected, setSelected] = useState<string | null>(
    initialMemberId && usable.some((m) => m.memberId === initialMemberId) ? initialMemberId : null,
  );
  const [pin, setPin] = useState("");
  const [error, setError] = useState<{ reason: string; until?: number } | null>(null);
  const [pending, startTransition] = useTransition();
  const pinRef = useRef<HTMLInputElement>(null);
  const member = usable.find((m) => m.memberId === selected) ?? null;
  const noPin = !!member && !member.wrapped;

  function submit() {
    if (!member) return;
    if (noPin) return onUnlock(member);
    if (pin.length < 4) return;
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
            {noPin ? (
              <p className="text-sm text-muted-foreground">{t("noPinYet")}</p>
            ) : (
              <>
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
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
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
              </>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error.reason === "locked" && error.until
                  ? t("errors.lockedUntil", { time: formatDateTime(new Date(error.until).toISOString(), locale, { timeStyle: "short" }) })
                  : t(`errors.${error.reason}` as "errors.wrong_pin")}
              </p>
            )}
            <Button type="submit" size="lg" className="h-12" disabled={!member || pending || (!noPin && pin.length < 4)}>
              {t("unlock")}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
