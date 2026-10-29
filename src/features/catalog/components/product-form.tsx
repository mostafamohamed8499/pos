"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArchiveIcon, ArchiveRestoreIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { ActionFieldError } from "@/lib/action-result";
import type { SellBy } from "@/lib/quantity";
import { newVariant, type ProductFormState, type VariantFormState } from "../form-state";
import { saveProduct, setProductActive, type ProductFormInput } from "../product-actions";
import { ProductImageInput } from "./product-image-input";

const NO_CATEGORY = "__none__";

export function ProductForm({
  initial,
  orgId,
  categories,
  canEdit,
}: {
  initial: ProductFormState;
  orgId: string;
  categories: Array<{ id: string; label: string }>;
  canEdit: boolean;
}) {
  const t = useTranslations("products");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const locale = useLocale();
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, ActionFieldError>>({});
  const readOnly = !canEdit;

  const set = <K extends keyof ProductFormState>(key: K, value: ProductFormState[K]) => setForm((f) => ({ ...f, [key]: value }));
  const setVariant = (index: number, patch: Partial<VariantFormState>) =>
    setForm((f) => ({ ...f, variants: f.variants.map((v, i) => (i === index ? { ...v, ...patch } : v)) }));

  const message = (key: string) => {
    const e = errors[key];
    if (!e) return undefined;
    const text = typeof e === "string" ? t(`errors.${e}` as "errors.nameAr") : t(`errors.${e.key}` as "errors.skuTaken", e.values);
    return [{ message: text }];
  };

  function submit() {
    if (pending) return; // Enter pressed twice: one save only
    const input: ProductFormInput = {
      id: form.id,
      nameAr: form.nameAr,
      nameEn: form.nameEn,
      categoryId: form.categoryId,
      imagePath: form.imagePath,
      isActive: form.isActive,
      variants: form.variants.map((v) => ({
        id: v.id,
        nameAr: v.nameAr,
        nameEn: v.nameEn,
        sellBy: v.sellBy,
        price: v.price,
        pricePerKg: v.pricePerKg,
        cost: v.cost,
        sku: v.sku,
        barcode: v.barcode,
        lowStock: v.lowStock,
        scalePlu: v.scalePlu,
        isActive: v.isActive,
      })),
    };
    startTransition(async () => {
      const result = await saveProduct(input);
      if (result.ok) {
        setErrors({});
        toast.success(t("saved"));
        if (initial.isNew) router.push(`/products/${result.data.id}`);
        else router.refresh();
      } else if (result.fieldErrors) {
        setErrors(result.fieldErrors);
      } else {
        toast.error(tCommon(result.error === "forbidden" ? "forbidden" : "unexpectedError"));
      }
    });
  }

  function toggleProductActive() {
    startTransition(async () => {
      const result = await setProductActive(form.id, !form.isActive);
      if (result.ok) {
        set("isActive", !form.isActive);
        router.refresh();
      } else toast.error(tCommon(result.error === "forbidden" ? "forbidden" : "unexpectedError"));
    });
  }

  return (
    <form
      data-readonly={readOnly}
      className="group/form mx-auto flex max-w-5xl flex-col gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">
          {initial.isNew ? t("new") : (locale === "en" && initial.nameEn) || initial.nameAr}
          {!initial.isNew && !form.isActive && (
            <Badge variant="outline" className="ms-2 align-middle">
              {t("archivedBadge")}
            </Badge>
          )}
        </h1>
        {canEdit && (
          <div className="flex gap-2">
            {!initial.isNew && (
              <Button type="button" variant="outline" disabled={pending} onClick={toggleProductActive}>
                {form.isActive ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
                {form.isActive ? t("archiveProduct") : t("restoreProduct")}
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={() => router.push("/products")}>
              {tCommon("cancel")}
            </Button>
            <Button type="submit" disabled={pending}>
              {tCommon("save")}
            </Button>
          </div>
        )}
      </div>

      {!initial.isNew && !form.isActive && (
        <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">{t("archivedNotice")}</p>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_16rem]">
        <Card>
          <CardHeader>
            <CardTitle>{t("details")}</CardTitle>
          </CardHeader>
          <CardContent>
            <FieldGroup>
              <div className="grid gap-4 md:grid-cols-2">
                <Field data-invalid={!!errors.nameAr}>
                  <FieldLabel htmlFor="nameAr">{t("nameAr")}</FieldLabel>
                  <Input id="nameAr" dir="rtl" value={form.nameAr} readOnly={readOnly} onChange={(e) => set("nameAr", e.target.value)} />
                  <FieldError errors={message("nameAr")} />
                </Field>
                <Field data-invalid={!!errors.nameEn}>
                  <FieldLabel htmlFor="nameEn">
                    {t("nameEn")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                  </FieldLabel>
                  <Input id="nameEn" dir="ltr" value={form.nameEn} readOnly={readOnly} onChange={(e) => set("nameEn", e.target.value)} />
                  <FieldError errors={message("nameEn")} />
                </Field>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="category">{t("category")}</FieldLabel>
                  <Select
                    value={form.categoryId ?? NO_CATEGORY}
                    disabled={readOnly}
                    onValueChange={(v) => set("categoryId", v === NO_CATEGORY ? null : v)}
                  >
                    <SelectTrigger id="category" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_CATEGORY}>{t("noCategory")}</SelectItem>
                      {categories.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                {initial.isNew && (
                  <Field orientation="horizontal" className="self-end">
                    <Switch id="isActive" checked={form.isActive} disabled={readOnly} onCheckedChange={(v) => set("isActive", v)} />
                    <FieldLabel htmlFor="isActive">{t("active")}</FieldLabel>
                  </Field>
                )}
              </div>
            </FieldGroup>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("image")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ProductImageInput
              orgId={orgId}
              productId={form.id}
              value={form.imagePath}
              savedPath={initial.imagePath}
              onChange={(path) => set("imagePath", path)}
              disabled={readOnly}
            />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>{t("variants")}</CardTitle>
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setForm((f) => ({ ...f, variants: [...f.variants, newVariant(f.variants.at(-1)?.sellBy)] }))}
            >
              <PlusIcon />
              {t("addVariant")}
            </Button>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {errors.variants && <FieldError errors={message("variants")} />}
          {form.variants.map((v, i) => {
            const weight = v.sellBy === "weight";
            const e = (field: string) => message(`variants.${i}.${field}`);
            return (
              <fieldset
                key={v.key}
                className={`grid gap-3 rounded-lg border p-3 sm:grid-cols-2 lg:grid-cols-4 ${v.isActive ? "" : "bg-muted/40 opacity-75"}`}
              >
                <div className="flex items-center justify-between gap-2 sm:col-span-2 lg:col-span-4">
                  <RadioGroup
                    value={v.sellBy}
                    disabled={readOnly}
                    onValueChange={(value) => setVariant(i, { sellBy: value as SellBy })}
                    className="flex gap-4"
                    aria-label={t("sellBy")}
                  >
                    <label className="flex items-center gap-2 text-sm">
                      <RadioGroupItem value="unit" />
                      {t("sellByUnit")}
                    </label>
                    <label className="flex items-center gap-2 text-sm">
                      <RadioGroupItem value="weight" />
                      {t("sellByWeight")}
                    </label>
                  </RadioGroup>
                  {e("sellBy") && <FieldError className="flex-1" errors={e("sellBy")} />}
                  <div className="flex items-center gap-2">
                    {!v.isActive && <Badge variant="outline">{t("variantArchived")}</Badge>}
                    {canEdit &&
                      (v.id ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => setVariant(i, { isActive: !v.isActive })}>
                          {v.isActive ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
                          {v.isActive ? t("archiveVariant") : t("restoreVariant")}
                        </Button>
                      ) : (
                        form.variants.length > 1 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setForm((f) => ({ ...f, variants: f.variants.filter((_, j) => j !== i) }))}
                          >
                            <Trash2Icon />
                            {t("removeNewVariant")}
                          </Button>
                        )
                      ))}
                  </div>
                </div>

                <Field data-invalid={!!e("nameAr")}>
                  <FieldLabel htmlFor={`v${i}-name`}>
                    {t("variantNameAr")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                  </FieldLabel>
                  <Input
                    id={`v${i}-name`}
                    value={v.nameAr}
                    readOnly={readOnly}
                    placeholder={t("variantNamePlaceholder")}
                    onChange={(ev) => setVariant(i, { nameAr: ev.target.value })}
                  />
                  <FieldError errors={e("nameAr")} />
                </Field>
                <Field data-invalid={!!e(weight ? "pricePerKg" : "price")}>
                  <FieldLabel htmlFor={`v${i}-price`}>{weight ? t("pricePerKg") : t("price")}</FieldLabel>
                  <MoneyInput
                    id={`v${i}-price`}
                    value={weight ? v.pricePerKg : v.price}
                    readOnly={readOnly}
                    currency={t("currency")}
                    onChange={(value) => setVariant(i, weight ? { pricePerKg: value } : { price: value })}
                  />
                  <FieldError errors={e(weight ? "pricePerKg" : "price")} />
                </Field>
                <Field data-invalid={!!e("cost")}>
                  <FieldLabel htmlFor={`v${i}-cost`}>
                    {weight ? t("costPerKg") : t("cost")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                  </FieldLabel>
                  <MoneyInput
                    id={`v${i}-cost`}
                    value={v.cost}
                    readOnly={readOnly}
                    currency={t("currency")}
                    onChange={(value) => setVariant(i, { cost: value })}
                  />
                  <FieldError errors={e("cost")} />
                </Field>
                <Field data-invalid={!!e("lowStock")}>
                  <FieldLabel htmlFor={`v${i}-low`}>
                    {t("lowStock")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                  </FieldLabel>
                  <div className="relative" dir="ltr">
                    <Input
                      id={`v${i}-low`}
                      dir="ltr"
                      inputMode="decimal"
                      value={v.lowStock}
                      readOnly={readOnly}
                      className="pe-12 text-start"
                      onChange={(ev) => setVariant(i, { lowStock: ev.target.value })}
                    />
                    <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                      {weight ? t("lowStockKg") : t("lowStockUnit")}
                    </span>
                  </div>
                  <FieldError errors={e("lowStock")} />
                </Field>
                <Field data-invalid={!!e("sku")}>
                  <FieldLabel htmlFor={`v${i}-sku`}>
                    {t("sku")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                  </FieldLabel>
                  <Input id={`v${i}-sku`} dir="ltr" value={v.sku} readOnly={readOnly} onChange={(ev) => setVariant(i, { sku: ev.target.value })} />
                  <FieldError errors={e("sku")} />
                </Field>
                <Field data-invalid={!!e("barcode")} className="sm:col-span-1 lg:col-span-2">
                  <FieldLabel htmlFor={`v${i}-barcode`}>{t("barcode")}</FieldLabel>
                  <Input
                    id={`v${i}-barcode`}
                    dir="ltr"
                    inputMode="numeric"
                    value={v.barcode}
                    readOnly={readOnly}
                    onChange={(ev) => setVariant(i, { barcode: ev.target.value })}
                  />
                  {!v.barcode && !readOnly && <FieldDescription>{t("barcodeAuto")}</FieldDescription>}
                  <FieldError errors={e("barcode")} />
                </Field>
                {weight && (
                  <Field data-invalid={!!e("scalePlu")}>
                    <FieldLabel htmlFor={`v${i}-plu`}>
                      {t("scalePlu")} <span className="text-muted-foreground group-data-[readonly=true]/form:hidden">({tCommon("optional")})</span>
                    </FieldLabel>
                    <Input
                      id={`v${i}-plu`}
                      dir="ltr"
                      inputMode="numeric"
                      value={v.scalePlu}
                      readOnly={readOnly}
                      onChange={(ev) => setVariant(i, { scalePlu: ev.target.value })}
                    />
                    {!readOnly && <FieldDescription>{t("scalePluHint")}</FieldDescription>}
                    <FieldError errors={e("scalePlu")} />
                  </Field>
                )}
              </fieldset>
            );
          })}
        </CardContent>
      </Card>
    </form>
  );
}

function MoneyInput({
  id,
  value,
  onChange,
  readOnly,
  currency,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  currency: string;
}) {
  return (
    <div className="relative" dir="ltr">
      <Input
        id={id}
        dir="ltr"
        inputMode="decimal"
        value={value}
        readOnly={readOnly}
        className="pe-12 text-start"
        onChange={(e) => onChange(e.target.value)}
      />
      <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">{currency}</span>
    </div>
  );
}
