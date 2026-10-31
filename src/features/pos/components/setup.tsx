"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { CheckIcon, MonitorIcon, PlusIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseEgp } from "@/lib/money";
import { createRegister, setRegister } from "../actions";
import { resetDevice, unsyncedCounts } from "../offline/db";
import { Keypad } from "./keypad";

type StoreRegisters = { id: string; name: string; registers: Array<{ id: string; name: string; code: string }> };

/** First run on a device: choose the branch and register this device sells on. */
export function RegisterSetup({
  stores,
  currentRegisterId,
  canEdit,
}: {
  stores: StoreRegisters[];
  currentRegisterId: string | null;
  canEdit: boolean;
}) {
  const t = useTranslations("pos.setup");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});

  function choose(registerId: string) {
    startTransition(async () => {
      // A register's queue only syncs while that register is open on this device.
      if (registerId !== currentRegisterId && currentRegisterId) {
        const counts = await unsyncedCounts(currentRegisterId);
        if (counts.pending + counts.failed > 0) return void toast.error(t("switchBlocked"));
      }
      const res = await setRegister(registerId);
      if (!res.ok) return void toast.error(tCommon(res.error as "forbidden"));
      router.push("/sell");
    });
  }

  function add(storeId: string) {
    startTransition(async () => {
      const res = await createRegister({ storeId, name, code });
      if (!res.ok) {
        setErrors(Object.fromEntries(Object.entries(res.fieldErrors ?? {}).map(([k, v]) => [k, String(v)])));
        if (!res.fieldErrors) toast.error(tCommon(res.error as "unexpectedError"));
        return;
      }
      setAddingFor(null);
      setName("");
      setCode("");
      setErrors({});
      router.refresh();
    });
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{t("description")}</p>
      </div>
      {stores.length === 0 && <p className="text-muted-foreground">{t("noStores")}</p>}
      {stores.map((store) => (
        <Card key={store.id}>
          <CardHeader>
            <CardTitle>{store.name}</CardTitle>
            {store.registers.length === 0 && <CardDescription>{t("noRegisters")}</CardDescription>}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="grid gap-2 sm:grid-cols-2">
              {store.registers.map((r) => (
                <Button
                  key={r.id}
                  variant={r.id === currentRegisterId ? "default" : "outline"}
                  className="h-14 justify-start gap-3 text-base"
                  disabled={pending}
                  onClick={() => choose(r.id)}
                >
                  {r.id === currentRegisterId ? <CheckIcon /> : <MonitorIcon />}
                  {r.name}
                  <span dir="ltr" className="ms-auto text-xs opacity-70">
                    {r.code}
                  </span>
                </Button>
              ))}
            </div>
            {canEdit &&
              (addingFor === store.id ? (
                <form
                  className="grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end"
                  onSubmit={(e) => {
                    e.preventDefault();
                    add(store.id);
                  }}
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`reg-name-${store.id}`}>{t("registerName")}</Label>
                    <Input id={`reg-name-${store.id}`} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!errors.name} />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`reg-code-${store.id}`}>{t("registerCode")}</Label>
                    <Input
                      id={`reg-code-${store.id}`}
                      dir="ltr"
                      value={code}
                      onChange={(e) => setCode(e.target.value.toUpperCase())}
                      placeholder="R2"
                      aria-invalid={!!errors.code}
                    />
                  </div>
                  <Button type="submit" disabled={pending}>
                    {tCommon("save")}
                  </Button>
                  {(errors.code || errors.name) && (
                    <p className="text-sm text-destructive sm:col-span-3">
                      {t(`errors.${errors.code ?? errors.name}` as "errors.code")}
                    </p>
                  )}
                </form>
              ) : (
                <Button variant="ghost" className="self-start" onClick={() => setAddingFor(store.id)}>
                  <PlusIcon />
                  {t("addRegister")}
                </Button>
              ))}
          </CardContent>
        </Card>
      ))}
      <DeviceReset />
      <Button variant="link" asChild className="self-start">
        <Link href="/">{t("back")}</Link>
      </Button>
    </div>
  );
}

/** Wipes the tills' data on this device. Refused while anything is unsynced; typed confirmation. */
function DeviceReset() {
  const t = useTranslations("pos.setup.reset");
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [pending, startTransition] = useTransition();
  const word = t("confirmWord");

  function reset() {
    startTransition(async () => {
      const counts = await unsyncedCounts();
      if (counts.pending + counts.failed > 0) return void toast.error(t("blocked", { count: String(counts.pending + counts.failed) }));
      await resetDevice();
      toast.success(t("done"));
      setOpen(false);
      setTyped("");
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {open ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              reset();
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="reset-confirm">{t("typeToConfirm", { word })}</Label>
              <Input id="reset-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </div>
            <Button type="submit" variant="destructive" disabled={pending || typed.trim() !== word}>
              {t("confirm")}
            </Button>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {t("cancel")}
            </Button>
          </form>
        ) : (
          <Button variant="outline" className="self-start" onClick={() => setOpen(true)}>
            {t("start")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/** Shown when the register has no open shift: the cashier counts the opening cash (works offline). */
export function OpenShiftCard({
  registerName,
  storeName,
  defaultCash = null,
  onOpen,
  children,
}: {
  registerName: string;
  storeName: string;
  /** The count of the drawer just closed (a handover usually starts with it). */
  defaultCash?: number | null;
  onOpen: (openingCash: number) => Promise<void>;
  children?: React.ReactNode;
}) {
  const t = useTranslations("pos.shift");
  const tCommon = useTranslations("common");
  const [cash, setCash] = useState(defaultCash != null ? (defaultCash / 100).toFixed(2) : "");
  const [error, setError] = useState(false);
  const [pending, startTransition] = useTransition();

  function submit() {
    const amount = cash.trim() ? parseEgp(cash) : 0;
    if (amount === null || amount < 0 || amount > 100_000_000_000) return setError(true);
    startTransition(async () => {
      try {
        await onOpen(amount);
      } catch {
        toast.error(tCommon("unexpectedError"));
      }
    });
  }

  return (
    <div className="flex min-h-dvh flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>{t("closedTitle")}</CardTitle>
          <CardDescription>{t("closedDescription", { register: registerName, store: storeName })}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <Label htmlFor="opening-cash">{t("openingCash")}</Label>
            <Input
              id="opening-cash"
              autoFocus
              inputMode="decimal"
              dir="ltr"
              value={cash}
              onChange={(e) => {
                setCash(e.target.value);
                setError(false);
              }}
              placeholder="0.00"
              aria-invalid={error}
              className="h-12 text-center text-2xl"
            />
            {error && <p className="text-sm text-destructive">{t("invalidAmount")}</p>}
            <Keypad value={cash} onChange={setCash} />
            <Button type="submit" size="lg" className="h-12" disabled={pending}>
              {t("open")}
            </Button>
            <Button variant="link" asChild>
              <Link href="/sell/setup">{t("changeRegister")}</Link>
            </Button>
          </form>
          {children}
        </CardContent>
      </Card>
    </div>
  );
}
