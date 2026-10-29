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
import { normalizeNumberInput } from "@/lib/numbers";
import { normalizePhone } from "@/lib/phone";
import { searchCustomers } from "../offline/catalog";
import { queueCustomer } from "../offline/outbox";
import { useTill } from "../offline/till-context";
import type { PosCustomer } from "../types";

export function CustomerSheet({
  open,
  current,
  onClose,
  onSelect,
}: {
  open: boolean;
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
        {open && <CustomerPicker current={current} onSelect={onSelect} />}
      </SheetContent>
    </Sheet>
  );
}

/** Customers come from the till's database; one added here is usable at once and syncs later. */
function CustomerPicker({
  current,
  onSelect,
}: {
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
  const { db, config } = useTill();

  useEffect(() => {
    if (!query.trim()) return;
    let live = true;
    const digits = normalizeNumberInput(query.trim()).replace(/[\s-]/g, "");
    const phonePrefix = /^\+?\d+$/.test(digits) ? digits.replace(/^\+?20/, "0") : null;
    const timer = setTimeout(() => {
      searchCustomers(db, query, phonePrefix)
        .then((r) => live && setResults(r))
        .catch(() => live && setResults([]));
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [db, query]);

  function save() {
    const trimmed = name.trim();
    const normalized = phone.trim() ? normalizePhone(phone) : null;
    const next: Record<string, string> = {};
    if (!trimmed || trimmed.length > 200) next.name = "name";
    if (phone.trim() && !normalized) next.phone = "phone";
    setErrors(next);
    if (Object.keys(next).length) return;
    startTransition(async () => {
      // A phone already on file (pulled to this till) is that customer.
      const existing = normalized ? await db.customers.where("phone").equals(normalized).first() : undefined;
      if (existing?.isActive) {
        toast.info(t("existing", { name: existing.name }));
        return onSelect({ id: existing.id, name: existing.name, phone: existing.phone });
      }
      try {
        await queueCustomer(db, { id: newId, orgId: config.org.id, name: trimmed, phone: normalized });
      } catch {
        return void toast.error(tCommon("unexpectedError"));
      }
      setNewId(crypto.randomUUID());
      onSelect({ id: newId, name: trimmed, phone: normalized });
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
