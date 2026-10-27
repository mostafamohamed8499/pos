"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { FormState } from "@/lib/form-state";
import { createOrganization } from "../actions";

type FieldName = "orgName" | "storeName" | "storePhone";

export function OnboardingForm() {
  const t = useTranslations("onboarding");
  const tCommon = useTranslations("common");
  const [state, action, pending] = useActionState<FormState, FormData>(createOrganization, {});

  const errorFor = (name: FieldName) => {
    const key = state.fieldErrors?.[name];
    return key ? [{ message: t(`errors.${key as FieldName}`) }] : undefined;
  };

  return (
    <form action={action} noValidate>
      <FieldGroup>
        {state.error && (
          <FieldError className="rounded-md bg-destructive/10 p-3">{tCommon("unexpectedError")}</FieldError>
        )}
        <Field data-invalid={!!state.fieldErrors?.orgName}>
          <FieldLabel htmlFor="orgName">{t("orgName")}</FieldLabel>
          <Input
            id="orgName"
            name="orgName"
            required
            placeholder={t("orgNamePlaceholder")}
            defaultValue={state.values?.orgName}
            aria-invalid={!!state.fieldErrors?.orgName}
          />
          <FieldError errors={errorFor("orgName")} />
        </Field>
        <Field data-invalid={!!state.fieldErrors?.storeName}>
          <FieldLabel htmlFor="storeName">{t("storeName")}</FieldLabel>
          <Input
            id="storeName"
            name="storeName"
            required
            placeholder={t("storeNamePlaceholder")}
            defaultValue={state.values?.storeName}
            aria-invalid={!!state.fieldErrors?.storeName}
          />
          <FieldError errors={errorFor("storeName")} />
        </Field>
        <Field data-invalid={!!state.fieldErrors?.storePhone}>
          <FieldLabel htmlFor="storePhone">{t("storePhone")}</FieldLabel>
          <Input
            id="storePhone"
            name="storePhone"
            type="tel"
            dir="ltr"
            inputMode="tel"
            autoComplete="tel"
            defaultValue={state.values?.storePhone}
            aria-invalid={!!state.fieldErrors?.storePhone}
          />
          <FieldError errors={errorFor("storePhone")} />
        </Field>
        <Field>
          <FieldLabel htmlFor="storeAddress">{t("storeAddress")}</FieldLabel>
          <Input id="storeAddress" name="storeAddress" defaultValue={state.values?.storeAddress} />
        </Field>
        <Button type="submit" disabled={pending} className="w-full">
          {t("submit")}
        </Button>
        <FieldDescription className="text-center">{t("trialNote")}</FieldDescription>
      </FieldGroup>
    </form>
  );
}
