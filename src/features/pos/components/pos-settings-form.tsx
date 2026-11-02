"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isValidScaleFormat, type ScaleFormat } from "@/lib/scale-barcode";
import { savePosSettings, setDayCutoff, setMyPin } from "../actions";
import { createMemberKey } from "../offline/keys";

export function PosSettingsForm({
  isOwner,
  canEdit,
  maxDiscountBp,
  storeName,
  scaleFormat,
  dayCutoffHour,
  hasPin,
  hasOfflineKey,
}: {
  isOwner: boolean;
  canEdit: boolean;
  maxDiscountBp: number;
  storeName: string | null;
  scaleFormat: ScaleFormat;
  /** Hour (0–6) the active branch's business day starts at. */
  dayCutoffHour: number | null;
  hasPin: boolean;
  /** A PIN set before Phase 4 has no offline key: entering it again makes one. */
  hasOfflineKey: boolean;
}) {
  const t = useTranslations("posSettings");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [maxDiscount, setMaxDiscount] = useState(String(maxDiscountBp / 100));
  const [prefixes, setPrefixes] = useState(scaleFormat.prefixes.join(", "));
  const [pluLength, setPluLength] = useState(String(scaleFormat.plu_length));
  const [value, setValue] = useState<ScaleFormat["value"]>(scaleFormat.value);
  const [cutoff, setCutoff] = useState(String(dayCutoffHour ?? 4));
  const [pin, setPin] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});

  const format = {
    prefixes: prefixes.split(/[\s,،]+/).filter(Boolean),
    plu_length: Number(pluLength),
    value,
  };
  const formatValid = isValidScaleFormat(format);
  const valueDigits = formatValid ? 12 - format.prefixes[0].length - format.plu_length : null;

  function run(action: () => Promise<{ ok: boolean; error?: string; fieldErrors?: Record<string, unknown> }>, after?: () => void) {
    startTransition(async () => {
      const res = await action();
      if (!res.ok) {
        setErrors(Object.fromEntries(Object.entries(res.fieldErrors ?? {}).map(([k, v]) => [k, String(v)])));
        if (!res.fieldErrors) toast.error(tCommon((res.error ?? "unexpectedError") as "unexpectedError"));
        return;
      }
      setErrors({});
      toast.success(tCommon("saved"));
      after?.();
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-4">
      {isOwner && (
        <Card>
          <CardHeader>
            <CardTitle>{t("discountTitle")}</CardTitle>
            <CardDescription>{t("discountDescription")}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                run(() => savePosSettings({ maxDiscountPercent: maxDiscount }));
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="max-discount">{t("maxDiscount")}</Label>
                <Input
                  id="max-discount"
                  dir="ltr"
                  inputMode="decimal"
                  className="w-32"
                  value={maxDiscount}
                  onChange={(e) => setMaxDiscount(e.target.value)}
                  aria-invalid={!!errors.maxDiscount}
                />
              </div>
              <Button type="submit" disabled={pending}>
                {tCommon("save")}
              </Button>
              {errors.maxDiscount && <p className="w-full text-sm text-destructive">{t("errors.percent")}</p>}
            </form>
          </CardContent>
        </Card>
      )}

      {canEdit && (
      <Card>
        <CardHeader>
          <CardTitle>{t("scaleTitle", { store: storeName ?? "—" })}</CardTitle>
          <CardDescription>{t("scaleDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-3 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => savePosSettings({ scaleFormat: format }));
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scale-prefixes">{t("prefixes")}</Label>
              <Input id="scale-prefixes" dir="ltr" value={prefixes} onChange={(e) => setPrefixes(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scale-plu">{t("pluLength")}</Label>
              <Select value={pluLength} onValueChange={setPluLength}>
                <SelectTrigger id="scale-plu">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {["4", "5", "6"].map((n) => (
                    <SelectItem key={n} value={n}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scale-value">{t("valueKind")}</Label>
              <Select value={value} onValueChange={(v) => setValue(v as ScaleFormat["value"])}>
                <SelectTrigger id="scale-value">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="weight">
                    {t("valueWeight")} {t("recommended")}
                  </SelectItem>
                  <SelectItem value="price">{t("valuePrice")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {value === "price" && (
              <p role="note" className="rounded-lg bg-amber-100 px-3 py-2 text-sm text-amber-950 sm:col-span-3 dark:bg-amber-950 dark:text-amber-100">
                {t("priceNote")}
              </p>
            )}
            <p className={formatValid ? "text-sm text-muted-foreground sm:col-span-3" : "text-sm text-destructive sm:col-span-3"}>
              {formatValid
                ? t("layout", {
                    prefix: format.prefixes[0],
                    plu: "P".repeat(format.plu_length),
                    value: (value === "weight" ? "W" : "$").repeat(valueDigits!),
                  })
                : t("errors.scaleFormat")}
            </p>
            <Button type="submit" className="justify-self-start" disabled={pending || !formatValid || !storeName}>
              {tCommon("save")}
            </Button>
          </form>
        </CardContent>
      </Card>
      )}

      {canEdit && dayCutoffHour !== null && (
        <Card>
          <CardHeader>
            <CardTitle>{t("dayTitle", { store: storeName ?? "—" })}</CardTitle>
            <CardDescription>{t("dayDescription")}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                run(() => setDayCutoff({ hour: Number(cutoff) }));
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="day-cutoff">{t("dayCutoff")}</Label>
                <Select value={cutoff} onValueChange={setCutoff}>
                  <SelectTrigger id="day-cutoff" className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {["0", "1", "2", "3", "4", "5", "6"].map((h) => (
                      <SelectItem key={h} value={h}>
                        <span dir="ltr">{`${h.padStart(2, "0")}:00`}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button type="submit" disabled={pending || cutoff === String(dayCutoffHour)}>
                {tCommon("save")}
              </Button>
              <p className="w-full text-sm text-muted-foreground">
                {cutoff === "0" ? t("dayCalendar") : t("dayExample", { hour: `${cutoff.padStart(2, "0")}:00` })}
              </p>
            </form>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t("pinTitle")}</CardTitle>
          <CardDescription>{hasPin ? t("pinSet") : t("pinDescription")}</CardDescription>
          {hasPin && !hasOfflineKey && (
            <p role="note" className="rounded-lg bg-amber-100 px-3 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
              {t("offlineKeyMissing")}
            </p>
          )}
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              // The browser makes the member key; the PIN only wraps it (offline/keys.ts).
              run(
                async () => setMyPin({ pin, ...(await createMemberKey(pin)) }),
                () => setPin(""),
              );
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="my-pin">{t("pin")}</Label>
              <Input
                id="my-pin"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                dir="ltr"
                className="w-32"
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                aria-invalid={!!errors.pin}
              />
            </div>
            <Button type="submit" disabled={pending || pin.length !== 6}>
              {hasPin ? t("changePin") : t("setPin")}
            </Button>
            {errors.pin && <p className="w-full text-sm text-destructive">{t("errors.weakPin")}</p>}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
