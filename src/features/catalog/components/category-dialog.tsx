"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { ActionFieldError } from "@/lib/action-result";
import { saveCategory } from "../category-actions";

export type CategoryRow = {
  id: string;
  name_ar: string;
  name_en: string | null;
  is_active: boolean;
  productCount: number;
};

export function CategoryDialog({
  open,
  onOpenChange,
  category,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  category: CategoryRow | null;
}) {
  const t = useTranslations("categories");
  const tCommon = useTranslations("common");
  const [pending, startTransition] = useTransition();
  const [fieldErrors, setFieldErrors] = useState<Record<string, ActionFieldError>>({});

  function onSubmit(formData: FormData) {
    startTransition(async () => {
      const result = await saveCategory(category?.id ?? null, {
        nameAr: String(formData.get("nameAr") ?? ""),
        nameEn: String(formData.get("nameEn") ?? ""),
      });
      if (result.ok) {
        toast.success(tCommon("saved"));
        setFieldErrors({});
        onOpenChange(false);
      } else if (result.fieldErrors) {
        setFieldErrors(result.fieldErrors);
      } else {
        toast.error(tCommon(result.error === "forbidden" ? "forbidden" : "unexpectedError"));
      }
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setFieldErrors({});
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{category ? t("editTitle") : t("new")}</DialogTitle>
        </DialogHeader>
        {/* key resets the uncontrolled inputs when switching between categories */}
        <form key={category?.id ?? "new"} action={onSubmit} noValidate>
          <FieldGroup>
            <Field data-invalid={!!fieldErrors.nameAr}>
              <FieldLabel htmlFor="cat-name-ar">{t("nameAr")}</FieldLabel>
              <Input id="cat-name-ar" name="nameAr" dir="rtl" defaultValue={category?.name_ar} autoFocus required />
              <FieldError errors={fieldErrors.nameAr ? [{ message: t("errors.nameAr") }] : undefined} />
            </Field>
            <Field data-invalid={!!fieldErrors.nameEn}>
              <FieldLabel htmlFor="cat-name-en">
                {t("nameEn")} <span className="text-muted-foreground">({tCommon("optional")})</span>
              </FieldLabel>
              <Input id="cat-name-en" name="nameEn" dir="ltr" defaultValue={category?.name_en ?? ""} />
              <FieldError errors={fieldErrors.nameEn ? [{ message: t("errors.nameEn") }] : undefined} />
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {tCommon("cancel")}
              </Button>
              <Button type="submit" disabled={pending}>
                {tCommon("save")}
              </Button>
            </DialogFooter>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}
