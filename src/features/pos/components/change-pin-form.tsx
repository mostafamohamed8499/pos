"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeNumberInput } from "@/lib/numbers";
import { setMyPin } from "../actions";
import { createMemberKey } from "../offline/keys";

const digits = (v: string) => normalizeNumberInput(v).replace(/\D/g, "").slice(0, 6);

/** A new 6-digit PIN (twice). The browser makes the member key it wraps (offline/keys.ts). */
export function ChangePinForm() {
  const t = useTranslations("changePin");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit() {
    if (pin.length !== 6) return setError("length");
    if (pin !== confirm) return setError("mismatch");
    startTransition(async () => {
      const res = await setMyPin({ pin, ...(await createMemberKey(pin)) });
      if (!res.ok) return setError(res.fieldErrors?.pin ? "weak" : "unexpected");
      router.replace("/");
      router.refresh();
    });
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="new-pin">{t("newPin")}</Label>
        <Input
          id="new-pin"
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          dir="ltr"
          autoFocus
          value={pin}
          onChange={(e) => {
            setPin(digits(e.target.value));
            setError(null);
          }}
          className="h-12 text-center text-2xl tracking-widest"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="confirm-pin">{t("confirmPin")}</Label>
        <Input
          id="confirm-pin"
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          dir="ltr"
          value={confirm}
          onChange={(e) => {
            setConfirm(digits(e.target.value));
            setError(null);
          }}
          className="h-12 text-center text-2xl tracking-widest"
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error === "unexpected" ? tCommon("unexpectedError") : t(`errors.${error}` as "errors.length")}
        </p>
      )}
      <Button type="submit" size="lg" className="h-12" disabled={pending || pin.length !== 6 || confirm.length !== 6}>
        {t("save")}
      </Button>
    </form>
  );
}
