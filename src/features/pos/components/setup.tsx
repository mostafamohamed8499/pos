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
import { createRegister, openShift, setRegister } from "../actions";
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
      <Button variant="link" asChild className="self-start">
        <Link href="/">{t("back")}</Link>
      </Button>
    </div>
  );
}

/** Shown when the register has no open shift: the cashier counts the opening cash. */
export function OpenShiftCard({ registerId, registerName, storeName }: { registerId: string; registerName: string; storeName: string }) {
  const t = useTranslations("pos.shift");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [cash, setCash] = useState("");
  const [error, setError] = useState(false);
  const [clientUuid] = useState(() => crypto.randomUUID());
  const [pending, startTransition] = useTransition();

  function submit() {
    startTransition(async () => {
      const res = await openShift({ registerId, openingCash: cash, clientUuid });
      if (!res.ok) {
        if (res.fieldErrors) return setError(true);
        return void toast.error(tCommon(res.error as "unexpectedError"));
      }
      router.refresh();
    });
  }

  return (
    <div className="flex flex-1 items-center justify-center p-4">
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
        </CardContent>
      </Card>
    </div>
  );
}
