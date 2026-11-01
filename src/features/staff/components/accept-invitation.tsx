"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { acceptInvitation, emailMeInvitationLink } from "../actions";

/** Accept as the signed-in user; an account that arrived by email link sets its password here. */
export function AcceptInvitation({ token }: { token: string }) {
  const t = useTranslations("invite");
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        startTransition(async () => {
          if (password.length < 8) return setError("password");
          const res = await acceptInvitation({ token, password });
          if (!res.ok) return setError(res.error);
          router.replace("/");
          router.refresh();
        });
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="invite-password">{t("password")}</Label>
        <Input id="invite-password" type="password" dir="ltr" autoComplete="new-password" value={password} required
          minLength={8} onChange={(e) => setPassword(e.target.value)} />
        <p className="text-xs text-muted-foreground">{t("passwordHint")}</p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t.has(`errors.${error}` as "errors.invitation_invalid") ? t(`errors.${error}` as "errors.invitation_invalid") : t("errors.unexpected")}
        </p>
      )}
      {error === "invitation_reauth" && (
        <Button
          type="button"
          variant="outline"
          disabled={pending || sent}
          onClick={() =>
            startTransition(async () => {
              const res = await emailMeInvitationLink(token);
              if (!res.ok) return setError(res.error);
              setSent(true);
            })
          }
        >
          {sent ? t("emailSent") : t("emailMe")}
        </Button>
      )}
      <Button type="submit" size="lg" disabled={pending}>
        {t("accept")}
      </Button>
    </form>
  );
}
