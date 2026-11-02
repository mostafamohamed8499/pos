"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeNumberInput } from "@/lib/numbers";
import { createClient } from "@/lib/supabase/client";

type Setup = { factorId: string; qr?: string; secret?: string };

/** Enrolls a TOTP factor (first time) or verifies the existing one; the session becomes aal2. */
export function MfaForm() {
  const t = useTranslations("admin.mfa");
  const router = useRouter();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const started = useRef(false);

  useEffect(() => {
    // Once per page: a second enroll would replace the factor the QR code shows.
    if (started.current) return;
    started.current = true;
    const supabase = createClient();
    (async () => {
      const { data } = await supabase.auth.mfa.listFactors();
      const verified = data?.totp.find((f) => f.status === "verified");
      if (verified) return setSetup({ factorId: verified.id });
      // An enrollment left unverified (page closed) is replaced by a fresh one.
      for (const f of data?.all ?? []) if (f.factor_type === "totp" && f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
      const { data: enrolled, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: `admin-${Date.now()}` });
      if (enrollError || !enrolled) return setError(t("wrong"));
      setSetup({ factorId: enrolled.id, qr: enrolled.totp.qr_code, secret: enrolled.totp.secret });
    })();
  }, [t]);

  if (!setup) return <p className="text-sm text-muted-foreground">{error ?? "…"}</p>;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        startTransition(async () => {
          const { error: verifyError } = await createClient().auth.mfa.challengeAndVerify({ factorId: setup.factorId, code });
          if (verifyError) {
            setCode("");
            return setError(t("wrong"));
          }
          router.replace("/admin");
          router.refresh();
        });
      }}
    >
      {setup.qr ? (
        <>
          <p className="text-sm">{t("enrollIntro")}</p>
          {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL from the auth server */}
          <img src={setup.qr} alt="" className="mx-auto size-44 rounded bg-white p-2" />
          <p className="text-xs break-all text-muted-foreground">
            {t("secret")}{" "}
            <span dir="ltr" data-testid="totp-secret" className="font-mono">{setup.secret}</span>
          </p>
        </>
      ) : (
        <p className="text-sm">{t("verifyIntro")}</p>
      )}
      <div className="flex flex-col gap-1">
        <Label htmlFor="mfa-code">{t("code")}</Label>
        <Input id="mfa-code" dir="ltr" inputMode="numeric" autoComplete="one-time-code" className="h-10" value={code}
          onChange={(e) => setCode(normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 6))} />
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={code.length !== 6 || pending}>
        {t("verify")}
      </Button>
    </form>
  );
}
