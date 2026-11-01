"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import type { LocalShiftTotals } from "../offline/shift-totals";

/** X (mid-shift, nothing closed) or Z (end of shift, with the count) report. */
export type ShiftReportData = {
  kind: "x" | "z";
  /** Z only: {STORE}-{REGISTER}-Z{seq}. */
  zNumber?: string | null;
  orgName: string;
  storeName: string;
  registerName: string;
  cashierName: string | null;
  openedAt: string;
  printedAt: string;
  totals: LocalShiftTotals;
  counted: number | null;
  approvedByName: string | null;
  pendingApproval: boolean;
};

function amount(piasters: number, locale: Locale) {
  return formatNumber(piasters / 100, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const METHODS = ["cash", "card", "instapay", "wallet", "exchange"] as const;

/** 80 mm, like the receipt. The till's own figures; the server's copy is on /shifts. */
export function ShiftReportView({ data }: { data: ShiftReportData }) {
  const t = useTranslations("pos.shiftReport");
  const tPay = useTranslations("pos.methods");
  const locale = useLocale() as Locale;
  const row = "flex justify-between gap-2";
  const tt = data.totals;
  const variance = data.counted === null ? null : data.counted - tt.expected;
  const line = (label: string, value: number, sign = "") => (
    <div className={row}>
      <span>{label}</span>
      <span dir="ltr">
        {sign}
        {amount(value, locale)}
      </span>
    </div>
  );

  return (
    <div className="receipt mx-auto w-[72mm] bg-white p-[2mm] font-sans text-[12px] leading-snug text-black">
      <div className="text-center">
        <div className="text-[15px] font-bold">{data.orgName}</div>
        <div>{data.storeName}</div>
        <div className="mt-1 text-[14px] font-bold">{data.kind === "x" ? t("xTitle") : t("zTitle")}</div>
        {data.zNumber && (
          <div dir="ltr" className="font-semibold">
            {data.zNumber}
          </div>
        )}
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      <div className={row}>
        <span>{t("register")}</span>
        <span>{data.registerName}</span>
      </div>
      <div className={row}>
        <span>{t("cashier")}</span>
        <span>{data.cashierName ?? "—"}</span>
      </div>
      <div className={row}>
        <span>{t("opened")}</span>
        <span>{formatDateTime(data.openedAt, locale, { dateStyle: "short", timeStyle: "short" })}</span>
      </div>
      <div className={row}>
        <span>{t("printed")}</span>
        <span>{formatDateTime(data.printedAt, locale, { dateStyle: "short", timeStyle: "short" })}</span>
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      <div className={row}>
        <span>{t("sales", { count: String(tt.salesCount) })}</span>
        <span>{amount(tt.salesTotal, locale)}</span>
      </div>
      <div className={row}>
        <span>{t("returns", { count: String(tt.returnsCount) })}</span>
        <span dir="ltr">−{amount(tt.returnsTotal, locale)}</span>
      </div>
      {tt.discountTotal > 0 && line(t("discounts"), tt.discountTotal, "−")}
      <hr className="my-1.5 border-dashed border-black" />
      {METHODS.filter((m) => tt.salesByMethod[m]).map((m) => (
        <div key={m} className={row}>
          <span>{tPay(m)}</span>
          <span>{amount(tt.salesByMethod[m], locale)}</span>
        </div>
      ))}
      <hr className="my-1.5 border-dashed border-black" />
      {line(t("opening"), tt.openingCash)}
      {line(t("cashSales"), tt.cashSales, "+")}
      {line(t("cashRefunds"), tt.cashRefunds, "−")}
      {line(t("payIns"), tt.payIns, "+")}
      {line(t("payOuts"), tt.payOuts + tt.expenses, "−")}
      <div className={`${row} font-bold`}>
        <span>{t("expected")}</span>
        <span>{formatEgp(tt.expected, locale)}</span>
      </div>
      {data.counted !== null && variance !== null && (
        <>
          <div className={row}>
            <span>{t("counted")}</span>
            <span>{formatEgp(data.counted, locale)}</span>
          </div>
          <div className={`${row} text-[14px] font-bold`}>
            <span>{t("variance")}</span>
            <span dir="ltr">
              {amount(variance, locale)} {variance === 0 ? "" : variance > 0 ? t("over") : t("short")}
            </span>
          </div>
          {data.approvedByName && <div>{t("approvedBy", { name: data.approvedByName })}</div>}
          {data.pendingApproval && <div className="font-bold">{t("pendingApproval")}</div>}
        </>
      )}
      <hr className="my-1.5 border-dashed border-black" />
      <div>
        {t("events", {
          voids: String(tt.events.void_line + tt.events.void_cart),
          noSale: String(tt.events.no_sale),
          overrides: String(tt.events.price_override),
        })}
      </div>
      {tt.unsynced > 0 && <div className="mt-1 text-center font-bold">{t("unsynced", { count: String(tt.unsynced) })}</div>}
    </div>
  );
}
