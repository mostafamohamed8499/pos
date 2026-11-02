"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeNumberInput } from "@/lib/numbers";
import { extendTrial, restoreOrg, restrictOrg, setComp, setDiscount } from "../actions";

/** Billing actions on one org (every one audited by the database). Dates are whole days, Cairo midnight. */
export function OrgActions({ orgId, inTrial, restricted, comp }: { orgId: string; inTrial: boolean; restricted: boolean; comp: boolean }) {
  const t = useTranslations("admin.orgs");
  const tErr = useTranslations("admin.errors");
  const [days, setDays] = useState("7");
  const [compUntil, setCompUntil] = useState("");
  const [compNote, setCompNote] = useState("");
  const [discount, setDiscountValue] = useState("");
  const [discountUntil, setDiscountUntil] = useState("");
  const [reason, setReason] = useState("");
  const [pending, startTransition] = useTransition();
  const toIso = (d: string) => (d ? new Date(`${d}T00:00:00+02:00`).toISOString() : null);
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    startTransition(async () => {
      const res = await fn();
      if (!res.ok) return void toast.error(tErr((res.error ?? "unexpectedError") as "forbidden"));
      toast.success(t("done"));
    });

  return (
    <Card>
      <CardHeader><CardTitle>{t("actions")}</CardTitle></CardHeader>
      <CardContent className="grid gap-4 text-sm md:grid-cols-2">
        {inTrial && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="trial-days">{t("days")}</Label>
              <Input id="trial-days" dir="ltr" inputMode="numeric" className="h-9 w-24" value={days}
                onChange={(e) => setDays(normalizeNumberInput(e.target.value).replace(/\D/g, ""))} />
            </div>
            <Button variant="outline" disabled={pending} onClick={() => run(() => extendTrial(orgId, Number(days)))}>{t("extendTrial")}</Button>
          </div>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="comp-until">{t("compUntil")}</Label>
            <Input id="comp-until" type="date" className="h-9" value={compUntil} onChange={(e) => setCompUntil(e.target.value)} />
          </div>
          <Input className="h-9 w-40" placeholder={t("compNote")} aria-label={t("compNote")} value={compNote} onChange={(e) => setCompNote(e.target.value)} />
          <Button variant="outline" disabled={pending || !compUntil} onClick={() => run(() => setComp(orgId, toIso(compUntil), compNote))}>{t("setComp")}</Button>
          {comp && <Button variant="ghost" disabled={pending} onClick={() => run(() => setComp(orgId, null, ""))}>{t("clearComp")}</Button>}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="discount">{t("discount")}</Label>
            <Input id="discount" dir="ltr" inputMode="decimal" className="h-9 w-24" value={discount}
              onChange={(e) => setDiscountValue(normalizeNumberInput(e.target.value))} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="discount-until">{t("discountUntil")}</Label>
            <Input id="discount-until" type="date" className="h-9" value={discountUntil} onChange={(e) => setDiscountUntil(e.target.value)} />
          </div>
          <Button variant="outline" disabled={pending || discount === "" || Number.isNaN(Number(discount))}
            onClick={() => run(() => setDiscount(orgId, Math.round(Number(discount) * 100), toIso(discountUntil)))}>
            {t("setDiscount")}
          </Button>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {restricted ? (
            <Button disabled={pending} onClick={() => run(() => restoreOrg(orgId))}>{t("restore")}</Button>
          ) : (
            <>
              <Input className="h-9 w-64" placeholder={t("restrictReason")} aria-label={t("restrictReason")} value={reason} onChange={(e) => setReason(e.target.value)} />
              <Button variant="destructive" disabled={pending || reason.trim().length < 3} onClick={() => run(() => restrictOrg(orgId, reason))}>{t("restrict")}</Button>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
