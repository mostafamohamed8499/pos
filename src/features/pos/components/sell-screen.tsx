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
import { cartReducer, emptyCart, lineGross, priceCart, type Cart, type CartLine, type CartOwner } from "../cart/cart-reducer";
import { findCode, PAGE_SIZE, searchVariants } from "../offline/catalog";
import { getMeta, type HeldRow, type SaleRow } from "../offline/db";
import { useLive } from "../offline/hooks";
import { verifyPin } from "../offline/identity";
import { proofMessage, sign } from "../offline/keys";
import { queueEvent, queueExchange, queueHeldUpdate, queueHold, queueSale, type KindApproval, type ReturnDraft } from "../offline/outbox";
import { localShiftTotals } from "../offline/shift-totals";
import { useTill } from "../offline/till-context";
import { transport } from "../offline/transport";
import { loadAutoPrint, saveAutoPrint, type ParkedCart } from "../parked";
import type { TenderLine } from "../payments";
import { receiptFromSale, type ReceiptData } from "../receipt/receipt-data";
import { useBarcodeScanner } from "../scanner";
import type { PosContext, PosVariant } from "../types";
import { ApprovalDialog } from "./approval-dialog";
import { useApprovalGate, useCan } from "./approval-gate";
import { CashMovementDialog } from "./cash-movement-dialog";
import { CloseShiftDialog } from "./close-shift-dialog";
import { ReturnDialog } from "./return-dialog";
import { ShiftReportDialog } from "./shift-report-dialog";
import type { ShiftReportData } from "../receipt/doc";
import type { PermissionKey } from "@/lib/permissions";
import { CartPanel } from "./cart-panel";
import { CustomerSheet } from "./customer-sheet";
import { LineEditorDialog } from "./line-editor";
import { ParkedSheet, ReceiptsSheet } from "./lists-sheets";
import { OrderDiscountDialog } from "./order-discount-dialog";
import { PaymentDialog } from "./payment-dialog";
import { ProductGrid, type ProductGridHandle } from "./product-grid";
import { ReceiptDialog } from "./receipt-dialog";
import { PrinterSheet } from "./printer-sheet";
import { SyncSheet } from "./sync-status";
import { TillBillingBar, useTillBilling } from "./billing-bar";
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
  | "printer"
  | "cart"
  | "return"
  | "cash"
  | "closeShift";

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
  // Subscription paused: the sale already in progress may be paid, new ones may not (returns,
  // cash movements and closing the drawer still work). Offline, the cached schedule decides.
  const billing = useTillBilling(config.billing);
  const restrictAt = config.billing?.restrict_at ? Date.parse(config.billing.restrict_at) : null;
  const finishingCart =
    cart.lines.length > 0 && restrictAt !== null && Date.parse(cart.firstLineAt ?? cart.startedAt) < restrictAt;
  const salesPaused = billing.kind === "restricted" && !finishingCart;
  const printer = till.printing.manager;

  const priced = useMemo(() => priceCart(cart, pos.pricesIncludeTax), [cart, pos.pricesIncludeTax]);
  const can = useCan();
  const gate = useApprovalGate();
  const returnScan = useRef<((code: string) => void) | null>(null);
  // An exchange in progress: the return's credit pays for this cart (both sync as one transaction).
  const [exchange, setExchange] = useState<ReturnDraft | null>(null);
  const [xReport, setXReport] = useState<ShiftReportData | null>(null);
  const credit = exchange ? Math.min(exchange.total, priced.total) : 0;
  const approvalNeeded =
    pos.role !== "owner" &&
    (!cart.approval || cart.approval.amount < priced.discountTotal) &&
    needsApproval(priced.discountTotal, priced.subtotal, pos.maxDiscountBp);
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
    dispatch({ type: "add", variant, quantity, key, scale, at: new Date().toISOString() });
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
  const busyDialog = ["payment", "approval", "receipt", "confirmNew", "cash", "closeShift"].includes(dialog ?? "");
  const onScan = useCallback(
    async (code: string) => {
      if (dialog === "return") return returnScan.current?.(code);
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
    [addByCode, busyDialog, dialog, scaleFormat, t],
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
  // Permissions and drawer events (voids, no-sale, reprints, overrides are logged and signed)
  // ---------------------------------------------------------------------------
  /** allow → {}, approve → a manager PIN, deny → null (refused, with a message). */
  async function permit(key: PermissionKey, amount: number, subject: string, description: string): Promise<KindApproval | null | false> {
    const level = can(key, amount);
    if (level === "allow") return null;
    if (level === "deny") {
      toast.error(tErrors("not_permitted"));
      return false;
    }
    const res = await gate.request({ keys: [key], subject, amount, description });
    return res?.[key] ?? false;
  }

  async function logEvent(
    kind: "void_line" | "void_cart" | "no_sale" | "reprint" | "price_override",
    amount: number,
    approval: KindApproval | null,
    extra: { clientUuid?: string; quantity?: number; variantId?: string; orderClientUuid?: string; detail?: Record<string, unknown> } = {},
  ) {
    try {
      await queueEvent(db, { config, deviceId: till.deviceId, actor, sessionMemberId, kind, amount, approval, ...extra });
      engine.kick();
    } catch {
      toast.error(tErrors("storage_failed"));
    }
  }

  /** Removes a line (or part of it): every removal is logged as a void, mis-scans included. */
  async function voidLine(line: CartLine, newQuantity: number | null) {
    const removedQty = newQuantity === null ? line.quantity : line.quantity - newQuantity;
    if (removedQty <= 0) return;
    const value = newQuantity === null ? lineGross(line) : lineGross(line) - lineGross({ ...line, quantity: newQuantity });
    const clientUuid = crypto.randomUUID();
    const approval = await permit("void_line", value, clientUuid, t("voids.lineDescription"));
    if (approval === false) return;
    if (newQuantity === null) {
      const lines = cart.lines;
      const index = lines.findIndex((l) => l.key === line.key);
      dispatch({ type: "remove", key: line.key });
      if (selectedKey === line.key) setSelectedKey(lines[index + 1]?.key ?? lines[index - 1]?.key ?? null);
    } else dispatch({ type: "setQuantity", key: line.key, quantity: newQuantity });
    await logEvent("void_line", value, approval, {
      clientUuid, quantity: removedQty, variantId: line.variant.variantId, orderClientUuid: cart.clientUuid,
    });
  }

  function setQuantity(line: CartLine, quantity: number) {
    if (quantity < line.quantity) return void voidLine(line, quantity);
    dispatch({ type: "setQuantity", key: line.key, quantity });
  }

  /** What every override in the cart takes off the catalog price (what an approval must cover). */
  function overrideReduction(lines: CartLine[]) {
    return lines.reduce((a, l) => a + Math.max(0, lineGross({ ...l, priceOverride: null }) - lineGross(l)), 0);
  }

  async function overridePrice(line: CartLine, price: number | null) {
    if ((line.priceOverride ?? null) === price) return;
    if (price !== null) {
      const reduction = overrideReduction(cart.lines.map((l) => (l.key === line.key ? { ...l, priceOverride: price } : l)));
      // An earlier approval covers the cart only up to the reduction it was given for.
      const covered = cart.overrideApproval && cart.overrideApproval.amount >= reduction;
      const approval = covered
        ? cart.overrideApproval!
        : await permit("price_override", reduction, cart.clientUuid, t("voids.overrideDescription"));
      if (approval === false) return;
      if (approval && !covered) dispatch({ type: "setOverrideApproval", approval });
      await logEvent("price_override", Math.abs(lineGross(line) - lineGross({ ...line, priceOverride: price })), approval, {
        quantity: line.quantity, variantId: line.variant.variantId, orderClientUuid: cart.clientUuid,
        detail: { catalog_price: line.variant.unitPrice, price },
      });
    }
    dispatch({ type: "setPriceOverride", key: line.key, price });
  }

  async function noSale() {
    const clientUuid = crypto.randomUUID();
    const approval = await permit("no_sale", 0, clientUuid, t("voids.noSaleDescription"));
    if (approval === false) return;
    // Logged first: a drawer that fails to open (printer off) must not lose the record.
    const kick = printer.openDrawer();
    await logEvent("no_sale", 0, approval, { clientUuid });
    const opened = await kick;
    if (opened === "opened") toast.success(t("voids.noSaleLogged"));
    else toast.warning(t("voids.noSaleLogged"), { description: t("printer.drawerUseKey") });
  }

  async function showXReport() {
    const approval = await permit("view_shift_totals", 0, crypto.randomUUID(), t("voids.xReportDescription"));
    if (approval === false || !config.shift) return;
    setXReport({
      kind: "x", orgName: pos.orgName, storeName: pos.store.name, registerName: pos.register.name,
      cashierName: members.find((m) => m.memberId === config.shift!.cashierMemberId)?.name ?? config.shift.openedByName,
      openedAt: config.shift.openedAt, printedAt: new Date().toISOString(), totals: await localShiftTotals(db, config.shift),
      counted: null, approvedByName: null, pendingApproval: false,
    });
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

  async function newOrder(confirmed = false) {
    if (cart.lines.length > 0 && !confirmed) return setDialog("confirmNew");
    if (cart.lines.length > 0) {
      const clientUuid = crypto.randomUUID();
      const approval = await permit("void_cart", priced.total, clientUuid, t("voids.cartDescription"));
      if (approval === false) return close();
      await logEvent("void_cart", priced.total, approval, { clientUuid, orderClientUuid: cart.clientUuid, quantity: cart.lines.length });
    }
    setExchange(null);
    dispatch({ type: "clear", clientUuid: crypto.randomUUID(), startedAt: new Date().toISOString() });
    setSelectedKey(null);
    close();
    gridRef.current?.focusSearch();
  }

  function pay() {
    if (cart.lines.length === 0 || submitting) return;
    if (salesPaused) return void toast.error(t("billingPaused"));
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
    let cashBack = false;
    const offline = !navigator.onLine || !engine.state.online;
    try {
      if (exchange) {
        const done = await queueExchange(db, {
          draft: exchange, cart, payments, priced, config, seller: actor, sessionMemberId, deviceId: till.deviceId, offline,
        });
        sale = done.sale;
        setExchange(null);
        // One drawer kick for the whole exchange, with the sale's receipt below.
        printReturn(done.ret, false);
        const back = done.ret.total - Math.min(done.ret.total, priced.total);
        cashBack = back > 0;
        if (back > 0) toast.info(t("exchange.giveBack", { amount: formatEgp(back, locale) }), { duration: 10_000 });
      } else {
        sale = await queueSale(db, { cart, payments, priced, config, seller: actor, sessionMemberId, deviceId: till.deviceId, offline });
      }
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
    else {
      // Cash in or out of the drawer: it opens whether or not the receipt prints.
      const drawer = cashBack || sale.changeDue > 0 || payments.some((p) => p.method === "cash" && p.amount > 0);
      if (autoPrint) void printer.print(data, { drawer });
      else if (drawer) void printer.openDrawer();
    }
    setSubmitting(false);
  }

  function printReturn(ret: import("../offline/db").ReturnRow, drawer = ret.refunds.some((f) => f.method === "cash" && f.amount > 0)) {
    void printer.print(
      { kind: "return", data: { orgName: pos.orgName, storeName: pos.store.name, storePhone: pos.store.phone, registerName: pos.register.name, ret } },
      { drawer },
    );
  }

  /** Reprinting a past receipt is a permission of its own, and logged. */
  async function reprint(data: ReceiptData) {
    const clientUuid = crypto.randomUUID();
    const approval = await permit("reprint", 0, clientUuid, t("voids.reprintDescription"));
    if (approval === false) return;
    void printer.print(data);
    await logEvent("reprint", 0, approval, { clientUuid, detail: { receipt_number: data.receiptNumber } });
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
          return void newOrder();
        case "F7":
          e.preventDefault();
          return setDialog("return");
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
          if (selected?.variant.sellBy === "unit" && !selected.scale && selected.quantity > 1) setQuantity(selected, selected.quantity - 1);
          return;
        case "Delete":
          if (selected) void voidLine(selected, null);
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
        if (line) setQuantity(line, line.quantity + delta);
      }}
      onRemove={(key) => {
        const line = cart.lines.find((l) => l.key === key);
        if (line) void voidLine(line, null);
      }}
      onOrderDiscount={() => setDialog("orderDiscount")}
      onCustomer={() => setDialog("customer")}
      onPark={park}
      onParked={() => setDialog("parked")}
      onNew={() => void newOrder()}
      onPay={pay}
    />
  );

  return (
    <div className="flex h-dvh flex-col bg-background">
      <PosTopBar
        pos={pos}
        isDevice={till.isDevice}
        onSync={() => setDialog("sync")}
        onLock={till.lock}
        onReceipts={() => setDialog("receipts")}
        onReturn={() => setDialog("return")}
        onCash={() => setDialog("cash")}
        onNoSale={() => void noSale()}
        onXReport={() => void showXReport()}
        onCloseShift={() => {
          setDialog("closeShift");
          // The drawer is counted next.
          void printer.openDrawer();
        }}
        onPrinter={() => setDialog("printer")}
        onHelp={() => setDialog("help")}
        autoPrint={autoPrint}
        onAutoPrint={(v) => {
          setAutoPrint(v);
          saveAutoPrint(v);
        }}
      />

      <TillBillingBar state={billing} canFinishCart={billing.kind === "restricted" && finishingCart} />

      {exchange && (
        <div role="status" className="flex items-center gap-3 border-b bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
          <span className="flex-1">
            {t("exchange.banner", { number: exchange.originalReceiptNumber ?? t("exchange.noReceipt"), amount: formatEgp(exchange.total, locale) })}
          </span>
          <Button size="sm" variant="outline" onClick={() => setExchange(null)}>
            {t("exchange.cancel")}
          </Button>
        </div>
      )}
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
        canOverride={can("price_override") !== "deny"}
        onClose={close}
        onSave={async (key, edit) => {
          const line = cart.lines.find((l) => l.key === key);
          close();
          if (!line) return;
          if (edit.quantity !== undefined && edit.quantity !== line.quantity) setQuantity(line, edit.quantity);
          dispatch({ type: "setLineDiscount", key, discount: edit.discount });
          if (edit.price !== undefined) await overridePrice(line, edit.price);
        }}
        onRemove={(key) => {
          const line = cart.lines.find((l) => l.key === key);
          close();
          if (line) void voidLine(line, null);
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
        total={priced.total - credit}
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
      <PrinterSheet open={dialog === "printer"} onClose={close} onTestDrawer={() => void noSale()} />
      <ReceiptDialog
        receipt={dialog === "receipt" ? (receipt?.data ?? null) : null}
        changeDue={receipt?.afterSale ? receipt.changeDue : undefined}
        onPrint={(data) => (receipt?.afterSale ? void printer.print(data) : void reprint(data))}
        onClose={() => {
          close();
          gridRef.current?.focusSearch();
        }}
        closeLabel={receipt?.afterSale ? t("newOrder") : t("close")}
      />
      <ShortcutsHelp open={dialog === "help"} onClose={close} />
      <ReturnDialog
        open={dialog === "return"}
        scanRef={returnScan}
        onClose={close}
        onReturned={(ret) => {
          close();
          printReturn(ret);
          toast.success(t("returnsDone", { amount: formatEgp(ret.total, locale) }));
        }}
        onExchange={(draft) => {
          close();
          setExchange(draft);
          toast.info(t("exchange.started"));
          gridRef.current?.focusSearch();
        }}
      />
      <CashMovementDialog
        open={dialog === "cash"}
        onClose={close}
        onSaved={(slip) => {
          // The slip goes in the drawer: printed now, or from the confirmation when auto-print is off.
          if (autoPrint) {
            void printer.print({ kind: "cash", data: slip }, { drawer: true });
            toast.success(t("cash.saved"));
          } else {
            void printer.openDrawer();
            toast.success(t("cash.saved"), {
              action: { label: t("cash.printSlip"), onClick: () => void printer.print({ kind: "cash", data: slip }) },
              duration: 15_000,
            });
          }
        }}
      />
      <CloseShiftDialog
        open={dialog === "closeShift"}
        cashierName={members.find((m) => m.memberId === config.shift?.cashierMemberId)?.name ?? pos.shift.openedByName}
        onClose={close}
        onClosed={(row, totals) =>
          till.onShiftClosed({
            kind: "z", zNumber: row.zNumber, orgName: pos.orgName, storeName: pos.store.name, registerName: pos.register.name,
            cashierName: members.find((m) => m.memberId === row.cashierMemberId)?.name ?? pos.shift.openedByName,
            openedAt: row.openedAt, printedAt: row.closedAt, totals, counted: row.counted,
            approvedByName: row.approvedByName, pendingApproval: row.pendingApproval,
          })
        }
      />
      <ShiftReportDialog data={xReport} onClose={() => setXReport(null)} onPrint={(d) => void printer.print({ kind: "shift", data: d })} />
      {gate.element}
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
            <AlertDialogAction variant="destructive" onClick={() => void newOrder(true)}>
              {t("confirmNew.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <span className="sr-only" aria-live="polite">
        {cart.lines.length > 0 ? t("totalLive", { amount: formatEgp(priced.total, locale) }) : ""}
      </span>
    </div>
  );
}
