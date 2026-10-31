"use client";

import { useEffect, useMemo, useState, type MutableRefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import { SearchIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import { priceOrder, weightGross } from "@/lib/pricing";
import { formatQuantity } from "@/lib/quantity";
import { allocateRefund } from "@/lib/refund";
import type { PermissionKey } from "@/lib/permissions";
import { variantLabel } from "../format";
import { PAGE_SIZE, searchVariants } from "../offline/catalog";
import type { ReturnLineRow, ReturnRow, SaleRow } from "../offline/db";
import { useLive } from "../offline/hooks";
import { queueReturn, type ReturnDraft } from "../offline/outbox";
import { findLocalSale, lineRefund, returnableFromSale, returnableFromServer, type ReturnableSale } from "../offline/returns";
import { useTill } from "../offline/till-context";
import { transport } from "../offline/transport";
import type { PosVariant } from "../types";
import { useApprovalGate, useCan } from "./approval-gate";

type Picked = { qty: string; damaged: boolean };
type Loose = { variant: PosVariant; qty: string; damaged: boolean };

/**
 * Returns: by receipt (scanned, typed, or from this till's recent sales; another register's
 * receipt is looked up online), by line or weight, never more than is left; or without a receipt.
 * Refund to the original tenders or cash, restock or damaged. "Exchange" hands the credit to the
 * cart instead: the return and the new sale then sync as one transaction.
 */
export function ReturnDialog({
  open,
  scanRef,
  onClose,
  onReturned,
  onExchange,
}: {
  open: boolean;
  /** The sell screen's scanner hands codes here while the dialog is open. */
  scanRef: MutableRefObject<((code: string) => void) | null>;
  onClose: () => void;
  onReturned: (ret: ReturnRow) => void;
  onExchange: (draft: ReturnDraft) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[95dvh] overflow-y-auto sm:max-w-2xl">
        {open && <ReturnForm scanRef={scanRef} onClose={onClose} onReturned={onReturned} onExchange={onExchange} />}
      </DialogContent>
    </Dialog>
  );
}

function ReturnForm({
  scanRef,
  onClose,
  onReturned,
  onExchange,
}: {
  scanRef: MutableRefObject<((code: string) => void) | null>;
  onClose: () => void;
  onReturned: (ret: ReturnRow) => void;
  onExchange: (draft: ReturnDraft) => void;
}) {
  const t = useTranslations("pos.returns");
  const tPos = useTranslations("pos");
  const tErrors = useTranslations("pos.errors");
  const tPay = useTranslations("pos.methods");
  const locale = useLocale() as Locale;
  const till = useTill();
  const { db, config } = till;
  const can = useCan();
  const gate = useApprovalGate();
  const clientUuid = useMemo(() => crypto.randomUUID(), []);
  const [code, setCode] = useState("");
  const [sale, setSale] = useState<ReturnableSale | null>(null);
  const [noReceipt, setNoReceipt] = useState(false);
  const [picked, setPicked] = useState<Record<number, Picked>>({});
  const [loose, setLoose] = useState<Loose[]>([]);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<PosVariant[]>([]);
  const [mode, setMode] = useState<"original" | "cash">("original");
  const [busy, setBusy] = useState(false);
  const recent = useLive(async () => (await db.sales.orderBy("createdAt").reverse().limit(15).toArray()) as SaleRow[], [db], []);

  async function open(receipt: string) {
    const c = receipt.trim();
    if (!c) return;
    const local = await findLocalSale(db, c);
    if (local) return choose(await returnableFromSale(db, local, locale));
    const res = await transport.findOrderForReturn(config.store.id, c);
    if (!res.ok) return toast.error(res.kind === "network" ? t("needsOnline") : tErrors("unexpected"));
    if (!res.data) return toast.error(t("notFound", { code: c }));
    choose(returnableFromServer(res.data, locale));
  }

  function choose(s: ReturnableSale) {
    setSale(s);
    setNoReceipt(false);
    setPicked({});
  }

  useEffect(() => {
    scanRef.current = (scanned) => {
      if (!sale && !noReceipt) void open(scanned);
    };
    return () => {
      scanRef.current = null;
    };
  });

  useEffect(() => {
    if (!noReceipt || !search.trim()) return;
    let live = true;
    void searchVariants(db, { query: search, categoryId: null, offset: 0, limit: PAGE_SIZE }).then((r) => live && setResults(r.items.slice(0, 8)));
    return () => {
      live = false;
    };
  }, [db, noReceipt, search]);

  // The draft as it stands: lines, amounts (same rules as the server), total.
  const lines: ReturnLineRow[] = [];
  let invalid = false;
  if (sale) {
    for (const l of sale.lines) {
      const p = picked[l.line];
      const qty = p ? Number(p.qty || 0) : 0;
      if (!qty) continue;
      const r = lineRefund(l, qty);
      if (!r) {
        invalid = true;
        continue;
      }
      lines.push({ line: l.line, variantId: l.variantId, name: l.name, sellBy: l.sellBy, quantity: qty, unitPrice: null,
        amount: r.amount, tax: r.tax, disposition: p.damaged ? "damaged" : "restock" });
    }
  } else if (noReceipt) {
    for (const x of loose) {
      const qty = Number(x.qty || 0);
      if (!Number.isSafeInteger(qty) || qty < 1) {
        invalid = true;
        continue;
      }
      const gross = x.variant.sellBy === "unit" ? qty * x.variant.unitPrice : weightGross(qty, x.variant.unitPrice);
      const priced = priceOrder([{ gross, taxRateBp: x.variant.taxRateBp }], null, config.org.pricesIncludeTax).lines[0];
      lines.push({ line: null, variantId: x.variant.variantId, name: variantLabel(x.variant, locale), sellBy: x.variant.sellBy,
        quantity: qty, unitPrice: x.variant.unitPrice, amount: priced.lineTotal, tax: priced.tax,
        disposition: x.damaged ? "damaged" : "restock" });
    }
  }
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const late = !!sale && Date.parse(sale.soldAt) < Date.now() - config.org.returnWindowDays * 86_400_000;
  const keys: PermissionKey[] = ["refund", ...(noReceipt || late ? (["return_no_receipt"] as const) : [])];
  const levels = keys.map((k) => can(k, total));
  const denied = levels.includes("deny");
  const split = mode === "original" && sale ? allocateRefund(sale.refundable, total) : null;

  async function draft(exchange = false): Promise<ReturnDraft | null> {
    if (!lines.length || invalid) return null;
    if (denied) {
      toast.error(tErrors("not_permitted"));
      return null;
    }
    const needed = keys.filter((_, i) => levels[i] === "approve");
    // The approval names where the money goes: an exchange and a no-receipt return pay in cash.
    const refundMode = noReceipt || exchange ? "cash" : mode;
    let approvals = {};
    if (needed.length) {
      const res = await gate.request({
        keys: needed,
        subject: clientUuid,
        amount: total,
        binding: refundMode,
        description: t(refundMode === "cash" ? "approvalDescriptionCash" : "approvalDescription", { amount: formatEgp(total, locale) }),
      });
      if (!res) return null;
      approvals = res;
    }
    return {
      clientUuid,
      orderClientUuid: sale?.orderClientUuid ?? null,
      originalReceiptNumber: sale?.receiptNumber ?? null,
      lines,
      total,
      refundMode,
      refunds: refundMode === "original" && split ? split : total > 0 ? [{ method: "cash", amount: total }] : [],
      approvals,
      reason: null,
    };
  }

  async function refund() {
    const d = await draft();
    if (!d) return;
    setBusy(true);
    try {
      const row = await queueReturn(db, {
        draft: d,
        config,
        deviceId: till.deviceId,
        actor: till.actor,
        sessionMemberId: till.sessionMemberId,
        offline: !navigator.onLine || !till.engine.state.online,
      });
      till.engine.kick();
      onReturned(row);
    } catch {
      setBusy(false);
      toast.error(tErrors("storage_failed"));
    }
  }

  async function exchange() {
    const d = await draft(true);
    if (d) onExchange(d);
  }

  const qtyInput = (value: string, onChange: (v: string) => void, label: string) => (
    <Input inputMode="numeric" dir="ltr" className="h-9 w-24 text-center" aria-label={label} value={value}
      onChange={(e) => onChange(normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 7))} />
  );

  return (
    <div className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{sale ? t("titleFor", { number: sale.receiptNumber }) : noReceipt ? t("noReceiptTitle") : t("title")}</DialogTitle>
        <DialogDescription>
          {sale
            ? t("soldBy", { date: formatDateTime(sale.soldAt, locale, { dateStyle: "short", timeStyle: "short" }), name: sale.sellerName ?? "—" })
            : t("description")}
        </DialogDescription>
      </DialogHeader>

      {!sale && !noReceipt && (
        <>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void open(code); }}>
            <Input autoFocus dir="ltr" placeholder={t("receiptPlaceholder")} aria-label={t("receiptNumber")} value={code} onChange={(e) => setCode(e.target.value)} />
            <Button type="submit" aria-label={t("find")}><SearchIcon /></Button>
          </form>
          <ul className="flex max-h-64 flex-col divide-y overflow-y-auto rounded-lg border" aria-label={t("recent")}>
            {recent.map((s) => (
              <li key={s.clientUuid}>
                <button type="button" className="flex w-full items-center justify-between gap-2 px-3 py-2 text-start text-sm hover:bg-muted"
                  onClick={async () => choose(await returnableFromSale(db, s, locale))}>
                  <span dir="ltr" className="font-medium">{s.serverReceiptNumber ?? s.receiptNumber}</span>
                  <span className="text-muted-foreground">{formatDateTime(s.createdAt, locale, { timeStyle: "short" })}</span>
                  <span>{formatEgp(s.total, locale)}</span>
                </button>
              </li>
            ))}
            {!recent.length && <li className="px-3 py-2 text-sm text-muted-foreground">{t("noRecent")}</li>}
          </ul>
          <Button variant="outline" onClick={() => setNoReceipt(true)} disabled={can("return_no_receipt", 0) === "deny"}>
            {t("withoutReceipt")}
          </Button>
        </>
      )}

      {sale && (
        <div className="flex flex-col gap-2">
          {late && <Badge variant="secondary" className="self-start">{t("late", { days: String(config.org.returnWindowDays) })}</Badge>}
          <div className="grid grid-cols-[1fr_auto_auto_auto] items-center gap-x-3 gap-y-2 text-sm">
            <span className="font-medium">{t("item")}</span>
            <span className="font-medium">{t("left")}</span>
            <span className="font-medium">{t("returnNow")}</span>
            <span className="font-medium">{t("damaged")}</span>
            {sale.lines.map((l) => {
              const left = l.sold - l.returnedQty;
              const p = picked[l.line] ?? { qty: "", damaged: false };
              const over = Number(p.qty || 0) > left;
              return (
                <div key={l.line} className="contents">
                  <span>{l.name}</span>
                  <span className={left === 0 ? "text-muted-foreground" : ""}>{formatQuantity(left, l.sellBy, locale)}</span>
                  <span className="flex items-center gap-1">
                    {qtyInput(p.qty, (v) => setPicked({ ...picked, [l.line]: { ...p, qty: v } }), t("returnQty", { name: l.name }))}
                    <span className="text-xs text-muted-foreground">{l.sellBy === "weight" ? t("grams") : t("pieces")}</span>
                    {over && <span role="alert" className="text-xs text-destructive">{t("overReturn")}</span>}
                  </span>
                  <Checkbox checked={p.damaged} disabled={left === 0} aria-label={t("damagedOf", { name: l.name })}
                    onCheckedChange={(c) => setPicked({ ...picked, [l.line]: { ...p, damaged: c === true } })} />
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("refundTo")}>
            <Button type="button" role="radio" aria-checked={mode === "original"} variant={mode === "original" ? "default" : "outline"} size="sm" onClick={() => setMode("original")}>
              {t("original")}
            </Button>
            <Button type="button" role="radio" aria-checked={mode === "cash"} variant={mode === "cash" ? "default" : "outline"} size="sm" onClick={() => setMode("cash")}>
              {t("cash")}
            </Button>
          </div>
          {mode === "original" && total > 0 && (
            <p className="text-sm text-muted-foreground">
              {split ? split.map((s) => `${tPay(s.method)} ${formatEgp(s.amount, locale)}`).join(" · ") : t("originalUnavailable")}
            </p>
          )}
        </div>
      )}

      {noReceipt && (
        <div className="flex flex-col gap-2">
          <Input autoFocus placeholder={t("searchItem")} aria-label={t("searchItem")} value={search} onChange={(e) => setSearch(e.target.value)} />
          {search.trim() !== "" && results.length > 0 && (
            <ul className="flex flex-col divide-y rounded-lg border">
              {results.map((v) => (
                <li key={v.variantId}>
                  <button type="button" className="flex w-full justify-between px-3 py-2 text-start text-sm hover:bg-muted"
                    onClick={() => { setLoose([...loose, { variant: v, qty: v.sellBy === "unit" ? "1" : "", damaged: false }]); setSearch(""); }}>
                    <span>{variantLabel(v, locale)}</span>
                    <span>{formatEgp(v.unitPrice, locale)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {loose.map((x, i) => (
            <div key={i} className="flex items-center gap-2 text-sm">
              <span className="flex-1">{variantLabel(x.variant, locale)}</span>
              {qtyInput(x.qty, (v) => setLoose(loose.map((y, j) => (j === i ? { ...y, qty: v } : y))), t("returnQty", { name: variantLabel(x.variant, locale) }))}
              <span className="text-xs text-muted-foreground">{x.variant.sellBy === "weight" ? t("grams") : t("pieces")}</span>
              <Checkbox checked={x.damaged} aria-label={t("damagedOf", { name: variantLabel(x.variant, locale) })}
                onCheckedChange={(c) => setLoose(loose.map((y, j) => (j === i ? { ...y, damaged: c === true } : y)))} />
              <Button type="button" variant="ghost" size="icon-sm" aria-label={tPos("removeLine")} onClick={() => setLoose(loose.filter((_, j) => j !== i))}>
                <Trash2Icon />
              </Button>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{t("noReceiptCash")}</p>
        </div>
      )}

      {(sale || noReceipt) && (
        <>
          <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3 text-lg font-semibold">
            <span>{t("total")}</span>
            <span>{formatEgp(total, locale)}</span>
          </div>
          {levels.includes("approve") && lines.length > 0 && <p className="text-sm text-muted-foreground">{t("needsApproval")}</p>}
          {denied && <p className="text-sm text-destructive">{tErrors("not_permitted")}</p>}
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={onClose}>{tPos("cancel")}</Button>
            <Button variant="secondary" disabled={!lines.length || invalid || busy || denied} onClick={() => void exchange()}>
              {t("exchange")}
            </Button>
            <Button disabled={!lines.length || invalid || busy || denied || (mode === "original" && !!sale && !split && total > 0)} onClick={() => void refund()}>
              {t("refund")}
            </Button>
          </DialogFooter>
        </>
      )}
      {gate.element}
    </div>
  );
}
