"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { unsyncedCounts } from "@/features/pos/offline/db";
import { normalizePairingCode } from "@/lib/pairing-code";
import { pairDevice } from "../actions";

/** A fresh browser enters (or scans into the URL) the code an owner/manager made, and becomes that till. */
export function PairForm({ initialCode }: { initialCode: string }) {
  const t = useTranslations("pair");
  const router = useRouter();
  const [code, setCode] = useState(initialCode);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        if (!normalizePairingCode(code)) return setError("pairing_code_invalid");
        startTransition(async () => {
          // This browser's tills must not lose anything: pairing signs out whoever is signed in here.
          const counts = await unsyncedCounts();
          if (counts.pending + counts.failed > 0) return setError("unsynced");
          const res = await pairDevice(code);
          if (!res.ok) return setError(res.error);
          router.replace("/sell");
          router.refresh();
        });
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="pair-code">{t("code")}</Label>
        <Input
          id="pair-code"
          dir="ltr"
          autoComplete="off"
          autoCapitalize="characters"
          autoFocus
          className="h-12 text-center font-mono text-2xl tracking-widest"
          placeholder="XXXX-XXXX"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().slice(0, 12))}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t.has(`errors.${error}` as "errors.unsynced") ? t(`errors.${error}` as "errors.unsynced") : t("errors.unexpected")}
        </p>
      )}
      <Button type="submit" size="lg" disabled={pending}>
        {t("submit")}
      </Button>
    </form>
  );
}
