"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { acceptInvitationNewAccount, emailMeInvitationLink } from "../actions";

function useInviteError() {
  const t = useTranslations("invite");
  return (key: string) => (t.has(`errors.${key}` as "errors.invitation_invalid") ? t(`errors.${key}` as "errors.invitation_invalid") : t("errors.unexpected"));
}

/** A new address, from the emailed link: the account is made only now, with this name and password. */
export function CreateAccountForm({ token, verify, email }: { token: string; verify: string; email: string }) {
  const t = useTranslations("invite");
  const errorText = useInviteError();
  const router = useRouter();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        if (name.trim().length < 2) return setError("name");
        if (password.length < 8) return setError("password");
        startTransition(async () => {
          const res = await acceptInvitationNewAccount({ token, verify, name, password });
          if (!res.ok) return setError(res.error);
          router.replace("/");
          router.refresh();
        });
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="invite-email">{t("email")}</Label>
        <Input id="invite-email" dir="ltr" value={email} readOnly />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="invite-name">{t("name")}</Label>
        <Input id="invite-name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="invite-new-password">{t("password")}</Label>
        <Input id="invite-new-password" type="password" dir="ltr" autoComplete="new-password" minLength={8} required
          value={password} onChange={(e) => setPassword(e.target.value)} />
        <p className="text-xs text-muted-foreground">{t("newPasswordHint")}</p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorText(error)}
        </p>
      )}
      <Button type="submit" size="lg" disabled={pending}>
        {t("createAndAccept")}
      </Button>
    </form>
  );
}

/** Emails the invited address its way in (a sign-in link, or a fresh invitation link). */
export function EmailMeLink({ token, label }: { token: string; label: string }) {
  const t = useTranslations("invite");
  const errorText = useInviteError();
  const [state, setState] = useState<"idle" | "sent" | string>("idle");
  const [pending, startTransition] = useTransition();
  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        disabled={pending || state === "sent"}
        onClick={() =>
          startTransition(async () => {
            const res = await emailMeInvitationLink(token);
            setState(res.ok ? "sent" : res.error);
          })
        }
      >
        {state === "sent" ? t("emailSent") : label}
      </Button>
      {state !== "idle" && state !== "sent" && (
        <p role="alert" className="text-sm text-destructive">
          {errorText(state)}
        </p>
      )}
    </div>
  );
}
