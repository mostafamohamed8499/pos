"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { normalizeNumberInput } from "@/lib/numbers";
import { parsePrintSettings, printSettingsToRow, type PrintSettings } from "@/lib/print-settings";
import { saveRegisterPrintSettings } from "../actions";
import { makeReceiptLogo } from "../receipt/logo";

export type RegisterPrintRow = { id: string; name: string; print_settings: unknown };

/** Owner/manager: the thermal printer and cash drawer of each register of the branch. */
export function PrinterSettingsCard({ registers }: { registers: RegisterPrintRow[] }) {
  const t = useTranslations("registers.printer");
  const [selected, setSelected] = useState(registers[0]?.id ?? "");
  const register = registers.find((r) => r.id === selected);
  if (!register) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {registers.length > 1 && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="printer-register">{t("register")}</Label>
            <Select value={selected} onValueChange={setSelected}>
              <SelectTrigger id="printer-register" className="w-full sm:w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {registers.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {/* Keyed: switching register starts from that register's saved settings. */}
        <SettingsForm key={register.id} register={register} />
      </CardContent>
    </Card>
  );
}

function SettingsForm({ register }: { register: RegisterPrintRow }) {
  const t = useTranslations("registers.printer");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [s, setS] = useState<PrintSettings>(() => parsePrintSettings(register.print_settings));
  const [pulse, setPulse] = useState(String(s.drawerPulseMs));
  const [logoBusy, setLogoBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const set = (patch: Partial<PrintSettings>) => setS((prev) => ({ ...prev, ...patch }));

  const pulseMs = Number(normalizeNumberInput(pulse));
  const pulseValid = Number.isInteger(pulseMs) && pulseMs >= 50 && pulseMs <= 500;

  async function pickLogo(f: File | undefined) {
    if (!f) return;
    setLogoBusy(true);
    const logo = await makeReceiptLogo(f);
    setLogoBusy(false);
    if (file.current) file.current.value = "";
    if (!logo) return void toast.error(t("logoFailed"));
    set({ logo, showLogo: true });
  }

  function save() {
    if (!pulseValid) return;
    startTransition(async () => {
      const res = await saveRegisterPrintSettings(register.id, printSettingsToRow({ ...s, drawerPulseMs: pulseMs }));
      if (res.ok) {
        toast.success(t("saved"));
        router.refresh();
      } else {
        toast.error(res.error === "forbidden" ? tCommon("forbidden") : res.error === "validation" ? t("invalid") : tCommon("unexpectedError"));
      }
    });
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="paper-width">{t("paperWidth")}</Label>
          <Select value={String(s.paperWidth)} onValueChange={(v) => set({ paperWidth: v === "58" ? 58 : 80 })}>
            <SelectTrigger id="paper-width">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="80">{t("width80")}</SelectItem>
              <SelectItem value="58">{t("width58")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="copies">{t("copies")}</Label>
          <Select value={String(s.copies)} onValueChange={(v) => set({ copies: v === "3" ? 3 : v === "2" ? 2 : 1 })}>
            <SelectTrigger id="copies">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1">1</SelectItem>
              <SelectItem value="2">2</SelectItem>
              <SelectItem value="3">3</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{t("copiesHint")}</p>
        </div>
      </div>

      <label className="flex items-center justify-between gap-3">
        <span>
          <span className="block text-sm font-medium">{t("autoCut")}</span>
          <span className="block text-xs text-muted-foreground">{t("autoCutHint")}</span>
        </span>
        <Switch checked={s.autoCut} onCheckedChange={(v) => set({ autoCut: v })} aria-label={t("autoCut")} />
      </label>

      <div className="flex flex-col gap-3 rounded-lg border p-3">
        <label className="flex items-center justify-between gap-3">
          <span>
            <span className="block text-sm font-medium">{t("drawer")}</span>
            <span className="block text-xs text-muted-foreground">{t("drawerHint")}</span>
          </span>
          <Switch checked={s.drawerEnabled} onCheckedChange={(v) => set({ drawerEnabled: v })} aria-label={t("drawer")} />
        </label>
        {s.drawerEnabled && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="drawer-pin">{t("drawerPin")}</Label>
              <Select value={String(s.drawerPin)} onValueChange={(v) => set({ drawerPin: v === "5" ? 5 : 2 })}>
                <SelectTrigger id="drawer-pin">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="2">{t("pin2")}</SelectItem>
                  <SelectItem value="5">{t("pin5")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="drawer-pulse">{t("drawerPulse")}</Label>
              <Input
                id="drawer-pulse"
                dir="ltr"
                inputMode="numeric"
                value={pulse}
                onChange={(e) => setPulse(e.target.value)}
                aria-invalid={!pulseValid}
              />
              <p className={pulseValid ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>{t("drawerPulseHint")}</p>
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded-lg border p-3">
        <label className="flex items-center justify-between gap-3">
          <span>
            <span className="block text-sm font-medium">{t("logo")}</span>
            <span className="block text-xs text-muted-foreground">{t("logoHint")}</span>
          </span>
          <Switch checked={s.showLogo} disabled={!s.logo} onCheckedChange={(v) => set({ showLogo: v })} aria-label={t("logo")} />
        </label>
        {s.logo && (
          <div className="flex justify-center rounded-md border bg-white p-2">
            {/* A data URL made above: nothing for next/image to optimise. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={s.logo} alt={t("logoAlt")} className="max-h-24" style={{ imageRendering: "pixelated" }} />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <input
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            aria-label={t("logoChoose")}
            onChange={(e) => void pickLogo(e.target.files?.[0])}
          />
          <Button type="button" variant="outline" size="sm" disabled={logoBusy} onClick={() => file.current?.click()}>
            {s.logo ? t("logoReplace") : t("logoChoose")}
          </Button>
          {s.logo && (
            <Button type="button" variant="ghost" size="sm" onClick={() => set({ logo: null })}>
              {t("logoRemove")}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="print-footer">{t("footer")}</Label>
        <Textarea id="print-footer" rows={2} maxLength={300} value={s.footer ?? ""} onChange={(e) => set({ footer: e.target.value || null })} />
        <p className="text-xs text-muted-foreground">{t("footerHint")}</p>
      </div>

      <div className="flex flex-col gap-2">
        <Button type="submit" disabled={pending || !pulseValid} className="self-start">
          {tCommon("save")}
        </Button>
        <p className="text-xs text-muted-foreground">{t("tillHint")}</p>
      </div>
    </form>
  );
}
