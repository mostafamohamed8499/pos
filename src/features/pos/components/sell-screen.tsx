"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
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
import { cartReducer, emptyCart, priceCart, type Cart, type CartOwner } from "../cart/cart-reducer";
import { findCode, PAGE_SIZE, searchVariants } from "../offline/catalog";
import { getMeta, type HeldRow, type SaleRow } from "../offline/db";
import { useLive } from "../offline/hooks";
import { verifyPin } from "../offline/identity";
import { proofMessage, sign } from "../offline/keys";
import { queueHeldUpdate, queueHold, queueSale } from "../offline/outbox";
import { useTill } from "../offline/till-context";
import { transport } from "../offline/transport";
import { loadAutoPrint, saveAutoPrint, type ParkedCart } from "../parked";
import type { TenderLine } from "../payments";
import { useBrowserPrinter } from "../receipt/printer";
import { receiptFromSale, type ReceiptData } from "../receipt/receipt-data";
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
import { SyncSheet } from "./sync-status";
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
  | "takeover"
  | "sync"
  | "cart";

const newCart = (owner: CartOwner) => emptyCart(crypto.randomUUID(), new Date().toISOString(), owner);

const toParked = (h: HeldRow): ParkedCart => ({ ...h.cart, parkedAt: h.parkedAt });

function isEditable(el: Element | null) {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement | null)?.isContentEditable;
}

/** Loads the selling member's open cart from the till's database, then shows the sell screen. */
export function SellScreen({ pos }: { pos: PosContext }) {
  const { db } = useTill();
  const [initial, setInitial] = useState<Cart | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void db.carts.get(pos.user.memberId).then((row) => live && setInitial(row?.cart ?? null));
    return () => {
      live = false;
    };
  }, [db, pos.user.memberId]);
  if (initial === undefined) return <div className="flex h-dvh items-center justify-center" aria-busy />;
  return <SellScreenInner pos={pos} initialCart={initial} />;
}

function SellScreenInner({ pos, initialCart }: { pos: PosContext; initialCart: Cart | null }) {
  const t = useTranslations("pos");
  const tErrors = useTranslations("pos.errors");
  const locale = useLocale() as Locale;
  const till = useTill();
  const { db, engine, config, members, sessionMemberId } = till;
  const scaleFormat = isValidScaleFormat(pos.store.scaleFormat) ? pos.store.scaleFormat : DEFAULT_SCALE_FORMAT;

  const me: CartOwner = { id: pos.user.id, memberId: pos.user.memberId, name: pos.user.name };
  const heldRows = useLive(() => db.held.where("status").equals("held").toArray(), [db], [] as HeldRow[]);
  const parked = useMemo(() => heldRows.map(toParked).sort((a, b) => (a.parkedAt < b.parkedAt ? 1 : -1)), [heldRows]);
  const [cart, dispatch] = useReducer(cartReducer, me, (owner) =>
    initialCart && initialCart.owner.memberId === owner.memberId ? initialCart : newCart(owner),
  );
  const [takingOver, setTakingOver] = useState<ParkedCart | null>(null);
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
    isCashier &&
    (!cart.approval || cart.approval.amount < priced.discountTotal) &&
    needsApproval(priced.discountTotal, priced.subtotal, pos.maxCashierDiscountBp);
  const approvers = members.filter((m) => m.role === "owner" || m.role === "manager");
  // Taking over a held cart is signed with a till key (the server checks it at sync).
  const tillApprovers = approvers.filter((m) => m.wrapped);
  const withinOfflineCap =
    priced.discountTotal <= config.org.maxOfflineApprovalAmount &&
    priced.discountTotal * 10000 <= priced.subtotal * config.org.maxOfflineApprovalBp;
  const actor = { memberId: me.memberId, userId: me.id, name: me.name };

  // A pull changed prices or stock: show them (the open cart keeps the prices it was rung up at).
  const catalogChangedAt = useLive(() => getMeta<string>(db, "catalogChangedAt"), [db], undefined);
  const seenCatalog = useRef(catalogChangedAt);
  useEffect(() => {
    if (catalogChangedAt === seenCatalog.current) return;
    seenCatalog.current = catalogChangedAt;
    gridRef.current?.reload();
  }, [catalogChangedAt]);

  // The open cart is kept per member in the till's database (survives reloads and user switches).
  useEffect(() => {
    if (cart.lines.length || cart.customer || cart.note) void db.carts.put({ memberId: cart.owner.memberId, cart });
    else void db.carts.delete(cart.owner.memberId);
  }, [db, cart]);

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
        match = await findCode(db, code, scaleFormat);
      } catch {
        toast.error(tErrors("unexpected"));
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
    [db, scaleFormat, addLine, pick, tErrors],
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
  /** Holds the open cart under its owner (synced to the register's held list). */
  async function park(silent = false) {
    if (cart.lines.length === 0) return false;
    try {
      await queueHold(db, cart, config, actor, sessionMemberId);
    } catch {
      toast.error(tErrors("storage_failed"));
      return false;
    }
    engine.kick();
    dispatch({ type: "load", cart: newCart(me) });
    setSelectedKey(null);
    if (!silent) toast.success(t("parkedToast"));
    return true;
  }

  /** Resumes a held order. Another member's needs an owner/manager approval first (takeover). */
  async function resume(c: ParkedCart, approval: { approverMemberId: string; keyId: string; proof: string } | null = null) {
    if (c.owner.memberId !== me.memberId && !approval) {
      setTakingOver(c);
      setDialog("takeover");
      return;
    }
    const held = heldRows.find((h) => h.cartUuid === c.clientUuid);
    if (!held) return;
    try {
      if (cart.lines.length > 0) await queueHold(db, cart, config, actor, sessionMemberId);
      await queueHeldUpdate(db, held, "resume", config, actor, sessionMemberId, approval);
    } catch {
      toast.error(tErrors("storage_failed"));
      return;
    }
    engine.kick();
    const { parkedAt: _parkedAt, ...resumed } = c;
    void _parkedAt;
    dispatch({ type: "load", cart: { ...resumed, owner: me, approval: null } });
    setSelectedKey(c.lines.at(-1)?.key ?? null);
    close();
  }

  /** Only the member who held an order can discard it. */
  async function discardParked(c: ParkedCart) {
    const held = heldRows.find((h) => h.cartUuid === c.clientUuid);
    if (!held || c.owner.memberId !== me.memberId) return;
    await queueHeldUpdate(db, held, "discard", config, actor, sessionMemberId, null);
    engine.kick();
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
    // Never sell a cart that belongs to someone else (it can only get here by resuming with approval).
    if (cart.owner.memberId !== me.memberId) return;
    if (approvalNeeded) {
      setAfterApproval(true);
      setDialog("approval");
      return;
    }
    setDialog("payment");
  }

  function showReceipt(sale: SaleRow, afterSale: boolean) {
    const data = receiptFromSale(
      sale,
      {
        name: pos.store.name,
        phone: pos.store.phone,
        address: pos.store.address,
        receiptHeader: pos.store.receiptHeader,
        receiptFooter: pos.store.receiptFooter,
      },
      pos.orgName,
      pos.register.name,
      locale,
    );
    setReceipt({ data, changeDue: sale.changeDue, afterSale });
    setDialog("receipt");
    return data;
  }

  /** The sale is recorded on this till first (receipt number included), then synced. */
  async function completeSale(payments: TenderLine[]) {
    setSubmitting(true);
    let sale: SaleRow;
    try {
      sale = await queueSale(db, {
        cart,
        payments,
        priced,
        config,
        seller: actor,
        sessionMemberId,
        deviceId: till.deviceId,
        offline: !navigator.onLine || !engine.state.online,
      });
    } catch {
      // Nothing was recorded (storage full or blocked): the cart and payment dialog stay.
      toast.error(tErrors("storage_failed"));
      setSubmitting(false);
      return;
    }
    engine.kick();
    close();
    dispatch({ type: "clear", clientUuid: crypto.randomUUID(), startedAt: new Date().toISOString() });
    setSelectedKey(null);
    gridRef.current?.reload();
    const data = showReceipt(sale, !sale.alreadySold);
    if (sale.alreadySold) toast.warning(t("alreadySold", { number: sale.receiptNumber }));
    else if (autoPrint) void printer.print(data);
    setSubmitting(false);
  }

  async function openReceipt(clientUuid: string) {
    const sale = await db.sales.get(clientUuid);
    if (sale) showReceipt(sale, false);
  }

  /** An owner/manager enters their PIN on this till; their till key signs `message` (works offline). */
  async function approve(approverMemberId: string, pin: string, message: string) {
    const approver = approvers.find((m) => m.memberId === approverMemberId);
    if (!approver) return { ok: false as const, reason: "not_approver" };
    if (!approver.wrapped) return { ok: false as const, reason: "not_enrolled" };
    const res = await verifyPin(db, approver, pin);
    if (!res.ok) return { ok: false as const, reason: res.reason };
    return { ok: true as const, keyId: res.keyId, proof: await sign(res.key, message) };
  }

  /**
   * A discount approval: signed on the till when the approver is enrolled here and the discount is
   * within the org's offline cap; otherwise the server checks the PIN (needs the internet).
   */
  async function approveDiscount(approverMemberId: string, pin: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const amount = priced.discountTotal;
    const approver = approvers.find((m) => m.memberId === approverMemberId);
    if (approver?.wrapped && withinOfflineCap) {
      const res = await approve(approverMemberId, pin, proofMessage.approve(cart.clientUuid, amount));
      if (!res.ok) return res;
      dispatch({ type: "setApproval", approval: { approverMemberId, keyId: res.keyId, amount, proof: res.proof } });
      return { ok: true };
    }
    const res = await transport.requestApproval({ storeId: pos.store.id, clientUuid: cart.clientUuid, approverMemberId, pin, amount });
    if (!res.ok) {
      if (res.kind !== "network") return { ok: false, reason: res.hint ?? "unexpected" };
      return { ok: false, reason: withinOfflineCap ? "not_enrolled" : "offline_cap" };
    }
    if (!res.data.ok || !res.data.approval_id) return { ok: false, reason: res.data.reason ?? "wrong_pin" };
    dispatch({ type: "setApproval", approval: { approverMemberId, amount, approvalId: res.data.approval_id } });
    return { ok: true };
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
          return void park();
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
        onSync={() => setDialog("sync")}
        onLock={till.lock}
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
        <ProductGrid
          ref={gridRef}
          categories={pos.categories}
          search={(opts) => searchVariants(db, { ...opts, limit: PAGE_SIZE })}
          onPick={pick}
          onSubmitQuery={submitQuery}
        />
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
        approvers={approvers}
        description={t("approval.description", { amount: formatEgp(priced.discountTotal, locale) })}
        onSubmit={approveDiscount}
        onClose={() => {
          setAfterApproval(false);
          close();
        }}
        onApproved={() => {
          toast.success(t("approval.approved"));
          setDialog(afterApproval ? "payment" : null);
          setAfterApproval(false);
        }}
      />
      <ApprovalDialog
        open={dialog === "takeover" && !!takingOver}
        approvers={tillApprovers}
        emptyText={t("approval.noTillApprovers")}
        description={t("parked.takeoverDescription", { name: takingOver?.owner.name ?? t("parked.someone") })}
        onSubmit={async (approverMemberId, pin) => {
          const res = await approve(approverMemberId, pin, proofMessage.takeover("resume", takingOver!.clientUuid, me.memberId));
          if (res.ok) {
            const held = takingOver!;
            setTakingOver(null);
            await resume(held, { approverMemberId, keyId: res.keyId, proof: res.proof });
            toast.success(t("parked.takenOver", { name: held.owner.name ?? t("parked.someone") }));
          }
          return res;
        }}
        onClose={() => {
          setTakingOver(null);
          setDialog("parked");
        }}
        onApproved={() => {}}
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
        current={cart.customer}
        onClose={close}
        onSelect={(customer) => {
          dispatch({ type: "setCustomer", customer });
          close();
        }}
      />
      <ParkedSheet
        open={dialog === "parked"}
        memberId={me.memberId}
        carts={parked}
        pricesIncludeTax={pos.pricesIncludeTax}
        onClose={close}
        onResume={(c) => void resume(c)}
        onDiscard={(c) => void discardParked(c)}
      />
      <ReceiptsSheet open={dialog === "receipts"} onClose={close} onOpenReceipt={(id) => void openReceipt(id)} />
      <SyncSheet open={dialog === "sync"} onClose={close} />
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
            <Button variant="outline" onClick={() => { void park(); close(); }}>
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
