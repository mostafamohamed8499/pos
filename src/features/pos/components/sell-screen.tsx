"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { ShoppingCartIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { Locale } from "@/i18n/config";
import { formatEgp } from "@/lib/money";
import { gramsForPrice, needsApproval } from "@/lib/pricing";
import { DEFAULT_SCALE_FORMAT, isValidScaleFormat, parseScaleBarcode } from "@/lib/scale-barcode";
import { completeOrder, findCode, loadOrderForReceipt, refreshVariants, salePayload, SaleError } from "../api";
import { cartReducer, emptyCart, priceCart, type Cart } from "../cart/cart-reducer";
import { errorKey } from "../format";
import { loadAutoPrint, loadCurrentCart, loadParked, saveAutoPrint, saveCurrentCart, saveParked } from "../parked";
import type { TenderLine } from "../payments";
import { useBrowserPrinter } from "../receipt/printer";
import { receiptFromOrder, type ReceiptData } from "../receipt/receipt-data";
import { useBarcodeScanner } from "../scanner";
import type { PosContext, PosVariant } from "../types";
import { ApprovalDialog } from "./approval-dialog";
import { CartPanel } from "./cart-panel";
import { CustomerSheet } from "./customer-sheet";
import { LineEditorDialog } from "./line-editor";
import { ParkedSheet, ReceiptsSheet } from "./lists-sheets";
import { OrderDiscountDialog } from "./order-discount-dialog";
import { PaymentDialog } from "./payment-dialog";
import { ProductGrid, type ProductGridHandle } from "./product-grid";
import { ReceiptDialog } from "./receipt-dialog";
import { PosTopBar, ShortcutsHelp } from "./top-bar";
import { WeightDialog } from "./weight-dialog";

type Dialog =
  | null
  | "weigh"
  | "line"
  | "orderDiscount"
  | "approval"
  | "payment"
  | "customer"
  | "parked"
  | "receipts"
  | "receipt"
  | "help"
  | "confirmNew"
  | "cart";

const newCart = () => emptyCart(crypto.randomUUID(), new Date().toISOString());

function parseDetail(detail: string | null): { order_id?: string } | null {
  try {
    return detail ? (JSON.parse(detail) as { order_id?: string }) : null;
  } catch {
    return null;
  }
}

function isEditable(el: Element | null) {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement | null)?.isContentEditable;
}

export function SellScreen({ pos }: { pos: PosContext }) {
  const t = useTranslations("pos");
  const tErrors = useTranslations("pos.errors");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const registerId = pos.register.id;
  const scaleFormat = isValidScaleFormat(pos.store.scaleFormat) ? pos.store.scaleFormat : DEFAULT_SCALE_FORMAT;

  // Rendered in the browser only (see sell-screen-loader), so device storage can seed state directly.
  const [cart, dispatch] = useReducer(cartReducer, registerId, (id) => loadCurrentCart(id) ?? newCart());
  const [parked, setParked] = useState<Cart[]>(() => loadParked(registerId));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [weighing, setWeighing] = useState<PosVariant | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [afterApproval, setAfterApproval] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<{ data: ReceiptData; changeDue: number; afterSale: boolean } | null>(null);
  const [autoPrint, setAutoPrint] = useState(loadAutoPrint);
  const gridRef = useRef<ProductGridHandle>(null);
  const { printer, element: printElement } = useBrowserPrinter();

  const priced = useMemo(() => priceCart(cart, pos.pricesIncludeTax), [cart, pos.pricesIncludeTax]);
  const isCashier = pos.role === "cashier";
  const approvalNeeded =
    isCashier && !cart.approvalId && needsApproval(priced.discountTotal, priced.subtotal, pos.maxCashierDiscountBp);

  useEffect(() => {
    saveCurrentCart(registerId, cart);
  }, [registerId, cart]);

  const close = useCallback(() => setDialog(null), []);

  // ---------------------------------------------------------------------------
  // Adding items
  // ---------------------------------------------------------------------------
  const addLine = useCallback((variant: PosVariant, quantity: number, scale?: { barcode: string; price: number | null }) => {
    const key = crypto.randomUUID();
    dispatch({ type: "add", variant, quantity, key, scale });
    setSelectedKey(key);
  }, []);

  const pick = useCallback(
    (variant: PosVariant) => {
      if (variant.sellBy === "weight") {
        setWeighing(variant);
        setDialog("weigh");
      } else {
        addLine(variant, 1);
      }
    },
    [addLine],
  );

  /** Barcode, SKU or scale label → cart. Returns false when nothing matched. */
  const addByCode = useCallback(
    async (code: string): Promise<boolean> => {
      let match;
      try {
        match = await findCode(pos.store.id, code);
      } catch {
        toast.error(tErrors("network"));
        return false;
      }
      if (!match) return false;
      const v = match.variant;
      if (match.scaleGrams !== null) {
        if (match.scaleGrams < 1 || match.scaleGrams > 1_000_000) {
          toast.error(tErrors("scale_label_invalid"));
          return true;
        }
        addLine(v, match.scaleGrams, { barcode: code, price: null });
      } else if (match.scalePrice !== null) {
        const grams = gramsForPrice(match.scalePrice, v.unitPrice);
        if (grams < 1) {
          toast.error(tErrors("scale_label_invalid"));
          return true;
        }
        addLine(v, grams, { barcode: code, price: match.scalePrice });
      } else {
        pick(v);
      }
      return true;
    },
    [pos.store.id, addLine, pick, tErrors],
  );

  // While a dialog that takes typed input is open, a scan is swallowed (and removed from the
  // focused field) instead of landing in it, e.g. as a huge cash amount.
  const busyDialog = ["payment", "approval", "receipt", "confirmNew"].includes(dialog ?? "");
  const onScan = useCallback(
    async (code: string) => {
      if (busyDialog) {
        toast.info(t("scanIgnored"));
        return;
      }
      if (!(await addByCode(code))) {
        // A label of our format whose PLU isn't on any product gets a clearer message.
        const label = parseScaleBarcode(code, scaleFormat);
        toast.error(label ? t("unknownPlu", { plu: String(label.plu) }) : t("unknownCode", { code }));
      }
    },
    [addByCode, busyDialog, scaleFormat, t],
  );

  useBarcodeScanner(onScan, true);

  async function submitQuery(query: string, results: PosVariant[]): Promise<boolean> {
    if (/^\S{4,}$/.test(query) && (await addByCode(query))) return true;
    if (results.length === 1) {
      pick(results[0]);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Order actions
  // ---------------------------------------------------------------------------
  function park() {
    if (cart.lines.length === 0) return;
    const next = [cart, ...parked.filter((c) => c.clientUuid !== cart.clientUuid)];
    setParked(next);
    saveParked(registerId, next);
    dispatch({ type: "clear", clientUuid: crypto.randomUUID(), startedAt: new Date().toISOString() });
    setSelectedKey(null);
    toast.success(t("parkedToast"));
  }

  function resume(c: Cart) {
    let next = parked.filter((p) => p.clientUuid !== c.clientUuid);
    if (cart.lines.length > 0) next = [cart, ...next];
    setParked(next);
    saveParked(registerId, next);
    dispatch({ type: "load", cart: c });
    setSelectedKey(c.lines.at(-1)?.key ?? null);
    close();
  }

  function discardParked(c: Cart) {
    const next = parked.filter((p) => p.clientUuid !== c.clientUuid);
    setParked(next);
    saveParked(registerId, next);
  }

  function newOrder(confirmed = false) {
    if (cart.lines.length > 0 && !confirmed) return setDialog("confirmNew");
    dispatch({ type: "clear", clientUuid: crypto.randomUUID(), startedAt: new Date().toISOString() });
    setSelectedKey(null);
    close();
    gridRef.current?.focusSearch();
  }

  function pay() {
    if (cart.lines.length === 0 || submitting) return;
    if (approvalNeeded) {
      setAfterApproval(true);
      setDialog("approval");
      return;
    }
    setDialog("payment");
  }

  async function showReceipt(orderId: string, changeDue: number, afterSale: boolean) {
    const order = await loadOrderForReceipt(orderId);
    const data = receiptFromOrder(
      order,
      {
        name: pos.store.name,
        phone: pos.store.phone,
        address: pos.store.address,
        receiptHeader: pos.store.receiptHeader,
        receiptFooter: pos.store.receiptFooter,
      },
      pos.orgName,
      locale,
    );
    setReceipt({ data, changeDue, afterSale });
    setDialog("receipt");
    return data;
  }

  async function completeSale(payments: TenderLine[]) {
    setSubmitting(true);
    try {
      const result = await completeOrder(
        salePayload(cart, { storeId: pos.store.id, registerId, shiftId: pos.shift.id }, priced.total, payments),
      );
      // The sale is final: start a new cart before anything else can fail.
      close();
      dispatch({ type: "clear", clientUuid: crypto.randomUUID(), startedAt: new Date().toISOString() });
      setSelectedKey(null);
      gridRef.current?.reload();
      try {
        const data = await showReceipt(result.orderId, result.changeDue, true);
        if (autoPrint) void printer.print(data);
      } catch {
        close();
        toast.success(t("saleDone", { number: result.receiptNumber }));
      }
    } catch (e) {
      const key = errorKey(e instanceof SaleError ? e.hint : null, e instanceof SaleError ? e.code : null);
      if (key === "price_changed" || key === "totals_mismatch") {
        try {
          dispatch({ type: "updatePrices", variants: await refreshVariants(cart) });
        } catch {
          // Keep the cart; the next attempt reports again.
        }
        // Org settings (tax mode, discount limit) come from the page: reload them too.
        if (key === "totals_mismatch") router.refresh();
        close();
      } else if (key === "replay_mismatch") {
        // This cart's key already belongs to a completed sale (its reply was lost, then the
        // cart changed). Show that sale; the cart stays, under a new key, for the cashier to fix.
        dispatch({ type: "rekey", clientUuid: crypto.randomUUID() });
        const earlier = parseDetail(e instanceof SaleError ? e.detail : null);
        if (earlier?.order_id) void openReceipt(earlier.order_id);
        else close();
      } else if (key === "approval_required") {
        setAfterApproval(true);
        setDialog("approval");
      } else if (key === "shift_not_open" || key === "register_unavailable") {
        router.refresh();
      }
      // Network errors keep the payment dialog open: retrying sends the same client_uuid.
      toast.error(tErrors(key));
    } finally {
      setSubmitting(false);
    }
  }

  async function openReceipt(orderId: string) {
    try {
      await showReceipt(orderId, 0, false);
    } catch {
      toast.error(tErrors("network"));
    }
  }

  // ---------------------------------------------------------------------------
  // Keyboard shortcuts (desktop cashiers)
  // ---------------------------------------------------------------------------
  const shortcuts = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    shortcuts.current = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const typing = isEditable(document.activeElement);
      if (dialog) return; // dialogs handle their own keys (Esc closes them)
      const lines = cart.lines;
      const index = lines.findIndex((l) => l.key === selectedKey);
      const selected = index >= 0 ? lines[index] : null;
      switch (e.key) {
        case "F2":
          e.preventDefault();
          return gridRef.current?.focusSearch();
        case "F4":
          e.preventDefault();
          return park();
        case "F8":
          e.preventDefault();
          return newOrder();
        case "F9":
          e.preventDefault();
          return pay();
      }
      if (typing) return;
      switch (e.key) {
        case "/":
          e.preventDefault();
          return gridRef.current?.focusSearch();
        case "?":
          return setDialog("help");
        case "ArrowDown":
        case "ArrowUp": {
          if (!lines.length) return;
          e.preventDefault();
          const next = e.key === "ArrowDown" ? Math.min(lines.length - 1, index + 1) : Math.max(0, index < 0 ? lines.length - 1 : index - 1);
          return setSelectedKey(lines[next].key);
        }
        case "+":
        case "=":
          if (selected?.variant.sellBy === "unit" && !selected.scale)
            dispatch({ type: "setQuantity", key: selected.key, quantity: selected.quantity + 1 });
          return;
        case "-":
          if (selected?.variant.sellBy === "unit" && !selected.scale && selected.quantity > 1)
            dispatch({ type: "setQuantity", key: selected.key, quantity: selected.quantity - 1 });
          return;
        case "Delete":
          if (selected) {
            dispatch({ type: "remove", key: selected.key });
            setSelectedKey(lines[index + 1]?.key ?? lines[index - 1]?.key ?? null);
          }
          return;
        case "Enter":
          if (selected) {
            setEditingKey(selected.key);
            setDialog("line");
          }
          return;
      }
    };
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => shortcuts.current(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const editingLine = cart.lines.find((l) => l.key === editingKey) ?? null;
  const cartPanel = (
    <CartPanel
      cart={cart}
      priced={priced}
      selectedKey={selectedKey}
      parkedCount={parked.length}
      onSelect={setSelectedKey}
      onEditLine={(key) => {
        setEditingKey(key);
        setDialog("line");
      }}
      onStep={(key, delta) => {
        const line = cart.lines.find((l) => l.key === key);
        if (line) dispatch({ type: "setQuantity", key, quantity: line.quantity + delta });
      }}
      onRemove={(key) => dispatch({ type: "remove", key })}
      onOrderDiscount={() => setDialog("orderDiscount")}
      onCustomer={() => setDialog("customer")}
      onPark={park}
      onParked={() => setDialog("parked")}
      onNew={() => newOrder()}
      onPay={pay}
    />
  );

  return (
    <div className="flex h-dvh flex-col bg-background">
      <PosTopBar
        pos={pos}
        onReceipts={() => setDialog("receipts")}
        onHelp={() => setDialog("help")}
        autoPrint={autoPrint}
        onAutoPrint={(v) => {
          setAutoPrint(v);
          saveAutoPrint(v);
        }}
      />

      <main className="grid min-h-0 flex-1 gap-3 p-3 lg:grid-cols-[minmax(22rem,38%)_1fr]">
        <div className="hidden min-h-0 flex-col lg:flex">{cartPanel}</div>
        <ProductGrid ref={gridRef} storeId={pos.store.id} categories={pos.categories} onPick={pick} onSubmitQuery={submitQuery} />
      </main>

      {/* Portrait tablets and phones: the cart lives in a sheet behind a sticky bar. */}
      <div className="flex items-center gap-2 border-t bg-background p-2 lg:hidden">
        <Button variant="outline" className="h-12 flex-1 justify-between" onClick={() => setDialog("cart")}>
          <span className="flex items-center gap-2">
            <ShoppingCartIcon />
            {t("itemsCount", { count: String(cart.lines.length) })}
          </span>
          <span className="font-semibold">{formatEgp(priced.total, locale)}</span>
        </Button>
        <Button className="h-12 px-6 text-base" onClick={pay} disabled={cart.lines.length === 0}>
          {t("payShort")}
        </Button>
      </div>
      <Sheet open={dialog === "cart"} onOpenChange={(o) => !o && close()}>
        <SheetContent side="bottom" className="h-[90dvh] p-3">
          <SheetHeader className="sr-only">
            <SheetTitle>{t("cart")}</SheetTitle>
          </SheetHeader>
          {cartPanel}
        </SheetContent>
      </Sheet>

      <WeightDialog
        variant={dialog === "weigh" ? weighing : null}
        onClose={close}
        onAdd={(variant, grams) => {
          addLine(variant, grams);
          close();
        }}
      />
      <LineEditorDialog
        line={dialog === "line" ? editingLine : null}
        onClose={close}
        onSave={(key, edit) => {
          if (edit.quantity !== undefined) dispatch({ type: "setQuantity", key, quantity: edit.quantity });
          dispatch({ type: "setLineDiscount", key, discount: edit.discount });
          close();
        }}
        onRemove={(key) => {
          dispatch({ type: "remove", key });
          close();
        }}
      />
      <OrderDiscountDialog
        open={dialog === "orderDiscount"}
        current={cart.orderDiscount}
        onClose={close}
        onSave={(discount) => {
          dispatch({ type: "setOrderDiscount", discount });
          close();
        }}
      />
      <ApprovalDialog
        open={dialog === "approval"}
        storeId={pos.store.id}
        clientUuid={cart.clientUuid}
        amount={priced.discountTotal}
        onClose={() => {
          setAfterApproval(false);
          close();
        }}
        onApproved={(approvalId) => {
          dispatch({ type: "setApproval", approvalId });
          toast.success(t("approval.approved"));
          setDialog(afterApproval ? "payment" : null);
          setAfterApproval(false);
        }}
      />
      <PaymentDialog
        open={dialog === "payment"}
        total={priced.total}
        submitting={submitting}
        onClose={close}
        onComplete={completeSale}
      />
      <CustomerSheet
        open={dialog === "customer"}
        orgId={pos.orgId}
        current={cart.customer}
        onClose={close}
        onSelect={(customer) => {
          dispatch({ type: "setCustomer", customer });
          close();
        }}
      />
      <ParkedSheet
        open={dialog === "parked"}
        carts={parked}
        pricesIncludeTax={pos.pricesIncludeTax}
        onClose={close}
        onResume={resume}
        onDiscard={discardParked}
      />
      <ReceiptsSheet open={dialog === "receipts"} registerId={registerId} onClose={close} onOpenReceipt={openReceipt} />
      <ReceiptDialog
        receipt={dialog === "receipt" ? (receipt?.data ?? null) : null}
        changeDue={receipt?.afterSale ? receipt.changeDue : undefined}
        onPrint={(data) => void printer.print(data)}
        onClose={() => {
          close();
          gridRef.current?.focusSearch();
        }}
        closeLabel={receipt?.afterSale ? t("newOrder") : t("close")}
      />
      <ShortcutsHelp open={dialog === "help"} onClose={close} />
      <AlertDialog open={dialog === "confirmNew"} onOpenChange={(o) => !o && close()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmNew.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("confirmNew.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <Button variant="outline" onClick={() => { park(); close(); }}>
              {t("park")}
            </Button>
            <AlertDialogAction variant="destructive" onClick={() => newOrder(true)}>
              {t("confirmNew.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {printElement}
      <span className="sr-only" aria-live="polite">
        {cart.lines.length > 0 ? t("totalLive", { amount: formatEgp(priced.total, locale) }) : ""}
      </span>
    </div>
  );
}
