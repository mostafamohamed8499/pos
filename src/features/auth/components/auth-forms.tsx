"use client";

import Link from "next/link";
import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { FormState } from "@/lib/form-state";
import { signIn, signUp } from "../actions";

function useFormMessages() {
  const t = useTranslations("auth");
  const tCommon = useTranslations("common");
  return {
    field: (key?: string) => (key ? [{ message: t(`errors.${key}` as "errors.email") }] : undefined),
    form: (key?: string) =>
      key === "invalidCredentials" || key === "emailTaken" || key === "callbackError" || key === "deactivated"
        ? t(key)
        : key
          ? tCommon("unexpectedError")
          : null,
  };
}

export function LoginForm({ initialError, next }: { initialError?: string; next?: string }) {
  const t = useTranslations("auth");
  const messages = useFormMessages();
  const [state, action, pending] = useActionState<FormState, FormData>(signIn, {
    error: initialError,
  });

  return (
    <form action={action} noValidate>
      {next && <input type="hidden" name="next" value={next} />}
      <FieldGroup>
        {state.error && (
          <FieldError className="rounded-md bg-destructive/10 p-3">{messages.form(state.error)}</FieldError>
        )}
        <Field data-invalid={!!state.fieldErrors?.email}>
          <FieldLabel htmlFor="email">{t("email")}</FieldLabel>
          <Input
            id="email"
            name="email"
            type="email"
            dir="ltr"
            autoComplete="email"
            required
            defaultValue={state.values?.email}
            aria-invalid={!!state.fieldErrors?.email}
          />
          <FieldError errors={messages.field(state.fieldErrors?.email)} />
        </Field>
        <Field data-invalid={!!state.fieldErrors?.password}>
          <FieldLabel htmlFor="password">{t("password")}</FieldLabel>
          <Input
            id="password"
            name="password"
            type="password"
            dir="ltr"
            autoComplete="current-password"
            required
            aria-invalid={!!state.fieldErrors?.password}
          />
          <FieldError errors={messages.field(state.fieldErrors?.password)} />
        </Field>
        <Button type="submit" disabled={pending} className="w-full">
          {t("login")}
        </Button>
        <FieldDescription className="text-center">
          {t("noAccount")} <Link href={next ? `/signup?next=${encodeURIComponent(next)}` : "/signup"}>{t("signup")}</Link>
        </FieldDescription>
      </FieldGroup>
    </form>
  );
}

export function SignupForm({ next }: { next?: string }) {
  const t = useTranslations("auth");
  const messages = useFormMessages();
  const [state, action, pending] = useActionState<FormState, FormData>(signUp, {});

  if (state.notice) {
    return <p className="rounded-md bg-muted p-4 text-sm">{t("checkEmail")}</p>;
  }

  return (
    <form action={action} noValidate>
      {next && <input type="hidden" name="next" value={next} />}
      <FieldGroup>
        {state.error && (
          <FieldError className="rounded-md bg-destructive/10 p-3">{messages.form(state.error)}</FieldError>
        )}
        <Field data-invalid={!!state.fieldErrors?.fullName}>
          <FieldLabel htmlFor="fullName">{t("fullName")}</FieldLabel>
          <Input
            id="fullName"
            name="fullName"
            autoComplete="name"
            required
            defaultValue={state.values?.fullName}
            aria-invalid={!!state.fieldErrors?.fullName}
          />
          <FieldError errors={messages.field(state.fieldErrors?.fullName)} />
        </Field>
        <Field data-invalid={!!state.fieldErrors?.email}>
          <FieldLabel htmlFor="email">{t("email")}</FieldLabel>
          <Input
            id="email"
            name="email"
            type="email"
            dir="ltr"
            autoComplete="email"
            required
            defaultValue={state.values?.email}
            aria-invalid={!!state.fieldErrors?.email}
          />
          <FieldError errors={messages.field(state.fieldErrors?.email)} />
        </Field>
        <Field data-invalid={!!state.fieldErrors?.password}>
          <FieldLabel htmlFor="password">{t("password")}</FieldLabel>
          <Input
            id="password"
            name="password"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            required
            minLength={8}
            aria-invalid={!!state.fieldErrors?.password}
          />
          <FieldDescription>{t("passwordHint")}</FieldDescription>
          <FieldError errors={messages.field(state.fieldErrors?.password)} />
        </Field>
        <Button type="submit" disabled={pending} className="w-full">
          {t("signup")}
        </Button>
        <FieldDescription className="text-center">
          {t("haveAccount")} <Link href={next ? `/login?next=${encodeURIComponent(next)}` : "/login"}>{t("login")}</Link>
        </FieldDescription>
      </FieldGroup>
    </form>
  );
}
