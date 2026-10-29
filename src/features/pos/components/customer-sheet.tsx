"use client";

import { useEffect, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { SearchIcon, UserPlusIcon, UserXIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useDirection } from "@/components/ui/direction";
import { addCustomer } from "../actions";
import { searchCustomers } from "../api";
import type { PosCustomer } from "../types";

export function CustomerSheet({
  open,
  orgId,
  current,
  onClose,
  onSelect,
}: {
  open: boolean;
  orgId: string;
  current: PosCustomer | null;
  onClose: () => void;
  onSelect: (customer: PosCustomer | null) => void;
}) {
  const t = useTranslations("pos.customer");
  const dir = useDirection();
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side={dir === "rtl" ? "left" : "right"} className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        {open && <CustomerPicker orgId={orgId} current={current} onSelect={onSelect} />}
      </SheetContent>
    </Sheet>
  );
}

function CustomerPicker({
  orgId,
  current,
  onSelect,
}: {
  orgId: string;
  current: PosCustomer | null;
  onSelect: (customer: PosCustomer | null) => void;
}) {
  const t = useTranslations("pos.customer");
  const tCommon = useTranslations("common");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PosCustomer[]>([]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [newId, setNewId] = useState(() => crypto.randomUUID());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!query.trim()) return;
    let live = true;
    const timer = setTimeout(() => {
      searchCustomers(orgId, query)
        .then((r) => live && setResults(r))
        .catch(() => live && setResults([]));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [orgId, query]);

  function save() {
    startTransition(async () => {
      const res = await addCustomer({ id: newId, name, phone });
      if (!res.ok) {
        setErrors(Object.fromEntries(Object.entries(res.fieldErrors ?? {}).map(([k, v]) => [k, String(v)])));
        if (!res.fieldErrors) toast.error(tCommon(res.error as "unexpectedError"));
        return;
      }
      if (res.data.existing) toast.info(t("existing", { name: res.data.customer.name }));
      setNewId(crypto.randomUUID());
      onSelect(res.data.customer);
    });
  }

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
      {current && (
        <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/50 px-3 py-2">
          <div>
            <div className="font-medium">{current.name}</div>
            {current.phone && (
              <div dir="ltr" className="text-sm text-muted-foreground">
                {current.phone}
              </div>
            )}
          </div>
          <Button variant="ghost" onClick={() => onSelect(null)}>
            <UserXIcon />
            {t("remove")}
          </Button>
        </div>
      )}

      {!adding ? (
        <>
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (!e.target.value.trim()) setResults([]);
              }}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="h-11 ps-9"
            />
          </div>
          <ul className="flex flex-col gap-1">
            {results.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-3 text-start hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                  onClick={() => onSelect(c)}
                >
                  <span className="font-medium">{c.name}</span>
                  {c.phone && (
                    <span dir="ltr" className="text-sm text-muted-foreground">
                      {c.phone}
                    </span>
                  )}
                </button>
              </li>
            ))}
            {query.trim() && results.length === 0 && (
              <li className="px-3 py-2 text-sm text-muted-foreground">{tCommon("noResults")}</li>
            )}
          </ul>
          <Button
            variant="outline"
            className="h-11"
            onClick={() => {
              setAdding(true);
              if (/^[+\d٠-٩\s]+$/.test(query.trim())) setPhone(query.trim());
              else setName(query.trim());
            }}
          >
            <UserPlusIcon />
            {t("add")}
          </Button>
        </>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="customer-name">{t("name")}</Label>
            <Input
              id="customer-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={!!errors.name}
              className="h-11"
            />
            {errors.name && <p className="text-sm text-destructive">{t("errors.name")}</p>}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="customer-phone">{t("phone")}</Label>
            <Input
              id="customer-phone"
              dir="ltr"
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              aria-invalid={!!errors.phone}
              className="h-11"
            />
            {errors.phone && <p className="text-sm text-destructive">{t("errors.phone")}</p>}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="flex-1" onClick={() => setAdding(false)}>
              {tCommon("cancel")}
            </Button>
            <Button type="submit" className="flex-1" disabled={pending || !name.trim()}>
              {t("saveAndAttach")}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
