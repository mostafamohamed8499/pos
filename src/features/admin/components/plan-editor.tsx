"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeNumberInput } from "@/lib/numbers";
import { parseEgp } from "@/lib/money";
import { FEATURE_KEYS } from "@/features/billing/types";
import { savePlan } from "../actions";

export type EditablePlan = {
  code: string;
  name_ar: string;
  name_en: string;
  price_monthly: number;
  price_yearly: number;
  trial_days: number;
  limits: Record<string, number | undefined>;
  features: Record<string, boolean>;
  is_active: boolean;
  sort_order: number;
};

const LIMITS = ["max_stores", "max_registers", "max_users", "max_products"] as const;
const egpText = (p: number) => (p / 100).toFixed(2);
const intOrNull = (s: string) => (s.trim() === "" ? null : Number(s));

/** One plan's editor; plan = null adds a new plan. */
export function PlanEditor({ plan }: { plan: EditablePlan | null }) {
  const t = useTranslations("admin.plans");
  const tBilling = useTranslations("billing");
  const tErr = useTranslations("admin.errors");
  const [code, setCode] = useState(plan?.code ?? "");
  const [nameAr, setNameAr] = useState(plan?.name_ar ?? "");
  const [nameEn, setNameEn] = useState(plan?.name_en ?? "");
  const [monthly, setMonthly] = useState(plan ? egpText(plan.price_monthly) : "");
  const [yearly, setYearly] = useState(plan ? egpText(plan.price_yearly) : "");
  const [trial, setTrial] = useState(String(plan?.trial_days ?? 14));
  const [limits, setLimits] = useState<Record<string, string>>(
    Object.fromEntries(LIMITS.map((k) => [k, plan?.limits[k] != null ? String(plan.limits[k]) : ""])),
  );
  const [features, setFeatures] = useState<Record<string, boolean>>(
    Object.fromEntries(FEATURE_KEYS.map((k) => [k, plan?.features[k] ?? true])),
  );
  const [active, setActive] = useState(plan?.is_active ?? true);
  const [order, setOrder] = useState(String(plan?.sort_order ?? 0));
  const [pending, startTransition] = useTransition();
  const num = (s: string) => normalizeNumberInput(s).replace(/[^\d]/g, "");

  function save() {
    const pm = parseEgp(monthly);
    const py = parseEgp(yearly);
    if (pm === null || py === null) return void toast.error(tErr("bad_plan"));
    startTransition(async () => {
      const res = await savePlan({
        code,
        name_ar: nameAr,
        name_en: nameEn,
        price_monthly: pm,
        price_yearly: py,
        trial_days: Number(trial),
        limits: {
          max_stores: intOrNull(limits.max_stores),
          max_registers: intOrNull(limits.max_registers),
          max_users: intOrNull(limits.max_users),
          max_products: intOrNull(limits.max_products),
        },
        features,
        is_active: active,
        sort_order: Number(order),
      });
      if (!res.ok) return void toast.error(tErr(res.error as "bad_plan"));
      toast.success(t("saved"));
    });
  }

  return (
    <Card data-plan-editor={plan?.code ?? "new"}>
      <CardHeader>
        <CardTitle>{plan ? `${plan.name_en} (${plan.code})` : t("add")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t("code")}><Input dir="ltr" value={code} disabled={!!plan} onChange={(e) => setCode(e.target.value.toLowerCase())} /></Field>
          <Field label={t("nameAr")}><Input dir="rtl" value={nameAr} onChange={(e) => setNameAr(e.target.value)} /></Field>
          <Field label={t("nameEn")}><Input dir="ltr" value={nameEn} onChange={(e) => setNameEn(e.target.value)} /></Field>
          <Field label={t("priceMonthly")}><Input dir="ltr" inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} /></Field>
          <Field label={t("priceYearly")}><Input dir="ltr" inputMode="decimal" value={yearly} onChange={(e) => setYearly(e.target.value)} /></Field>
          <Field label={t("trialDays")}><Input dir="ltr" inputMode="numeric" value={trial} onChange={(e) => setTrial(num(e.target.value))} /></Field>
        </div>
        <div>
          <p className="mb-1 font-medium">{t("limits")}</p>
          <div className="grid gap-3 sm:grid-cols-4">
            {LIMITS.map((k) => (
              <Field key={k} label={k === "max_products" ? k : tBilling(`limits.${k}`)}>
                <Input dir="ltr" inputMode="numeric" value={limits[k]} onChange={(e) => setLimits({ ...limits, [k]: num(e.target.value) })} />
              </Field>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-4">
          <span className="font-medium">{t("features")}</span>
          {FEATURE_KEYS.map((k) => (
            <label key={k} className="flex items-center gap-2">
              <Checkbox checked={features[k]} onCheckedChange={(v) => setFeatures({ ...features, [k]: v === true })} />
              {tBilling(`features.${k}`)}
            </label>
          ))}
          <label className="flex items-center gap-2">
            <Checkbox checked={active} onCheckedChange={(v) => setActive(v === true)} />
            {t("active")}
          </label>
          <label className="flex items-center gap-2">
            {t("sortOrder")}
            <Input dir="ltr" inputMode="numeric" className="h-8 w-16" value={order} onChange={(e) => setOrder(num(e.target.value))} />
          </label>
        </div>
        <Button className="self-start" disabled={pending} onClick={save}>{t("save")}</Button>
      </CardContent>
    </Card>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
