"use client";

import { useEffect, useState, useTransition } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import QRCode from "qrcode";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatPairingCode } from "@/lib/pairing-code";
import { createPairingCode, revokePairingCode, unpairDevice } from "../actions";

export type DeviceRow = {
  member_id: string;
  status: "active" | "disabled";
  register_name: string | null;
  paired_at: string;
  last_seen_at: string | null;
  pending_count: number;
  failed_count: number;
};
export type CodeRow = { id: string; register_name: string | null; register_id: string | null; expires_at: string };

const NEW = "new";

function useErrorText() {
  const t = useTranslations("staff");
  const tCommon = useTranslations("common");
  return (key: string) =>
    key === "forbidden" ? tCommon("forbidden") : t.has(`errors.${key}` as "errors.not_allowed") ? t(`errors.${key}` as "errors.not_allowed") : tCommon("unexpectedError");
}

/** Pair a new till for the active branch: a code (and its QR) valid 15 minutes, then its devices. */
export function PairingPanel({
  storeId,
  registers,
  devices,
  codes,
}: {
  storeId: string;
  registers: Array<{ id: string; name: string }>;
  devices: DeviceRow[];
  codes: CodeRow[];
}) {
  const t = useTranslations("registers");
  const locale = useLocale() as Locale;
  const errorText = useErrorText();
  const [target, setTarget] = useState<string>(NEW);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ code: string; expiresAt: string; qr: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const registerName = (id: string | null) => registers.find((r) => r.id === id)?.name;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>{t("pairTitle")}</CardTitle>
          <CardDescription>{t("pairDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          {issued ? (
            <IssuedCode issued={issued} onDone={() => setIssued(null)} />
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                setError(null);
                startTransition(async () => {
                  const res = await createPairingCode(
                    target === NEW ? { storeId, name, code } : { storeId, registerId: target },
                  );
                  if (!res.ok) {
                    const field = res.fieldErrors && Object.values(res.fieldErrors)[0];
                    return setError(typeof field === "string" ? field : res.error);
                  }
                  const link = `${window.location.origin}/pair?code=${res.data.code}`;
                  const qr = await QRCode.toDataURL(link, { margin: 1, width: 240 });
                  setIssued({ code: res.data.code, expiresAt: res.data.expiresAt, qr });
                })
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label>{t("register")}</Label>
                <Select value={target} onValueChange={setTarget}>
                  <SelectTrigger aria-label={t("register")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NEW}>{t("newRegister")}</SelectItem>
                    {registers.map((r) => (
                      <SelectItem key={r.id} value={r.id}>
                        {t("replaceDevice", { name: r.name })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {target === NEW && (
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="reg-name">{t("name")}</Label>
                    <Input id="reg-name" value={name} onChange={(e) => setName(e.target.value)} />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="reg-code">{t("code")}</Label>
                    <Input id="reg-code" dir="ltr" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={10} />
                  </div>
                </div>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {errorText(error)}
                </p>
              )}
              <Button type="submit" disabled={pending || (target === NEW && (!name.trim() || !code.trim()))} className="self-start">
                {t("makeCode")}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>

      {codes.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">{t("activeCodes")}</h2>
          <ul className="flex flex-col gap-1">
            {codes.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                <span>
                  {c.register_name ?? registerName(c.register_id)} · {t("expiresAt", { time: formatDateTime(c.expires_at, locale) })}
                </span>
                <Button size="sm" variant="ghost" disabled={pending}
                  onClick={() => startTransition(async () => {
                    const res = await revokePairingCode(c.id);
                    if (!res.ok) toast.error(errorText(res.error));
                  })}
                >
                  {t("revoke")}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-semibold">{t("devices")}</h2>
        {devices.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noDevices")}</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("register")}</TableHead>
                  <TableHead>{t("pairedAt")}</TableHead>
                  <TableHead>{t("lastSeen")}</TableHead>
                  <TableHead>{t("unsynced")}</TableHead>
                  <TableHead className="text-end">{t("actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {devices.map((d) => (
                  <TableRow key={d.member_id} className={d.status === "disabled" ? "text-muted-foreground" : undefined}>
                    <TableCell>{d.register_name ?? "—"}</TableCell>
                    <TableCell>{formatDateTime(d.paired_at, locale)}</TableCell>
                    <TableCell>{d.last_seen_at ? formatDateTime(d.last_seen_at, locale) : "—"}</TableCell>
                    <TableCell>{formatNumber(d.pending_count + d.failed_count, locale)}</TableCell>
                    <TableCell className="text-end">
                      {d.status === "active" ? (
                        <UnpairButton device={d} />
                      ) : (
                        <Badge variant="outline">{t("unpaired")}</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}

function IssuedCode({ issued, onDone }: { issued: { code: string; expiresAt: string; qr: string }; onDone: () => void }) {
  const t = useTranslations("registers");
  const [left, setLeft] = useState(() => Math.max(0, new Date(issued.expiresAt).getTime() - Date.now()));
  useEffect(() => {
    const id = setInterval(() => setLeft(Math.max(0, new Date(issued.expiresAt).getTime() - Date.now())), 1000);
    return () => clearInterval(id);
  }, [issued.expiresAt]);
  const mm = String(Math.floor(left / 60000)).padStart(2, "0");
  const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <p className="text-sm text-muted-foreground">{t("codeHelp")}</p>
      {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL made in this browser */}
      <img src={issued.qr} alt={t("qrAlt")} width={240} height={240} className="rounded-md border bg-white p-2" />
      <p className="font-mono text-4xl font-semibold tracking-widest" dir="ltr" data-testid="pairing-code">
        {formatPairingCode(issued.code)}
      </p>
      <p className="text-sm">{left > 0 ? t("expiresIn", { time: `${mm}:${ss}` }) : t("expired")}</p>
      <Button variant="outline" onClick={onDone}>
        {t("done")}
      </Button>
    </div>
  );
}

function UnpairButton({ device }: { device: DeviceRow }) {
  const t = useTranslations("registers");
  const locale = useLocale() as Locale;
  const errorText = useErrorText();
  const [pending, startTransition] = useTransition();
  return (
    <Button size="sm" variant="ghost" disabled={pending}
      onClick={() => startTransition(async () => {
        if (!window.confirm(t("unpairConfirm", { name: device.register_name ?? "" }))) return;
        let res = await unpairDevice(device.member_id);
        if (!res.ok && res.error === "pending") {
          if (!window.confirm(t("unpairPending", { count: formatNumber(Number(res.fieldErrors?.pending ?? 0), locale) }))) return;
          res = await unpairDevice(device.member_id, true);
        }
        if (!res.ok) return void toast.error(errorText(res.error));
        toast.success(t("unpairedToast"));
      })}
    >
      {t("unpair")}
    </Button>
  );
}
