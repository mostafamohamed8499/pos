"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { normalizeNumberInput } from "@/lib/numbers";
import { savePlatformSettings } from "../actions";

export type PlatformSettings = {
  payment_instructions: {
    instapay?: string;
    wallet?: string;
    bank?: { name?: string; account?: string; iban?: string; holder?: string };
    note_ar?: string;
    note_en?: string;
  };
  vat_rate_bp: number;
  grace_days: number;
  cancel_after_days: number;
  seller: { name_ar?: string; name_en?: string; address?: string; tax_id?: string };
};

export function SettingsEditor({ settings }: { settings: PlatformSettings }) {
  const t = useTranslations("admin.settings");
  const tBilling = useTranslations("billing");
  const tErr = useTranslations("admin.errors");
  const tCommon = useTranslations("common");
  const pi = settings.payment_instructions;
  const [f, setF] = useState({
    instapay: pi.instapay ?? "", wallet: pi.wallet ?? "", bankName: pi.bank?.name ?? "", account: pi.bank?.account ?? "",
    iban: pi.bank?.iban ?? "", holder: pi.bank?.holder ?? "", noteAr: pi.note_ar ?? "", noteEn: pi.note_en ?? "",
    vat: String(settings.vat_rate_bp / 100), grace: String(settings.grace_days), cancelAfter: String(settings.cancel_after_days),
    sellerAr: settings.seller.name_ar ?? "", sellerEn: settings.seller.name_en ?? "", address: settings.seller.address ?? "",
    taxId: settings.seller.tax_id ?? "",
  });
  const [pending, startTransition] = useTransition();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const input = (k: keyof typeof f, label: string, dir: "ltr" | "auto" = "auto") => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`ps-${k}`}>{label}</Label>
      <Input id={`ps-${k}`} dir={dir} value={f[k]} onChange={set(k)} />
    </div>
  );

  function save() {
    const vat = Number(normalizeNumberInput(f.vat));
    startTransition(async () => {
      const res = await savePlatformSettings({
        payment_instructions: {
          instapay: f.instapay, wallet: f.wallet,
          bank: { name: f.bankName, account: f.account, iban: f.iban, holder: f.holder },
          note_ar: f.noteAr, note_en: f.noteEn,
        },
        vat_rate_bp: Math.round(vat * 100),
        grace_days: Number(normalizeNumberInput(f.grace)),
        cancel_after_days: Number(normalizeNumberInput(f.cancelAfter)),
        seller: { name_ar: f.sellerAr, name_en: f.sellerEn, address: f.address, tax_id: f.taxId },
      });
      if (!res.ok) return void toast.error(tErr(res.error as "bad_settings"));
      toast.success(t("saved"));
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader><CardTitle>{t("instructions")}</CardTitle></CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          {input("instapay", tBilling("instapay"), "ltr")}
          {input("wallet", tBilling("wallet"), "ltr")}
          {input("bankName", tBilling("bankName"))}
          {input("holder", tBilling("holder"))}
          {input("account", tBilling("account"), "ltr")}
          {input("iban", tBilling("iban"), "ltr")}
          <div className="flex flex-col gap-1">
            <Label htmlFor="ps-noteAr">{t("noteAr")}</Label>
            <Textarea id="ps-noteAr" dir="rtl" value={f.noteAr} onChange={set("noteAr")} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="ps-noteEn">{t("noteEn")}</Label>
            <Textarea id="ps-noteEn" dir="ltr" value={f.noteEn} onChange={set("noteEn")} />
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>{t("seller")}</CardTitle></CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          {input("sellerAr", t("nameAr"))}
          {input("sellerEn", t("nameEn"))}
          {input("address", t("address"))}
          {input("taxId", t("taxId"), "ltr")}
        </CardContent>
      </Card>
      <Card>
        <CardContent className="grid gap-3 pt-6 sm:grid-cols-3">
          {input("vat", t("vat"), "ltr")}
          {input("grace", t("grace"), "ltr")}
          {input("cancelAfter", t("cancelAfter"), "ltr")}
        </CardContent>
      </Card>
      <Button className="self-start" disabled={pending} onClick={save}>{tCommon("save")}</Button>
    </div>
  );
}
