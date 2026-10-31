"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatQuantity } from "@/lib/quantity";
import type { ReturnRow } from "../offline/db";
import { ReceiptBarcode } from "./barcode";

export type ReturnReceiptData = {
  orgName: string;
  storeName: string;
  storePhone: string | null;
  registerName: string;
  ret: ReturnRow;
};

function amount(piasters: number, locale: Locale) {
  return formatNumber(piasters / 100, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** The customer's copy of a return (or the return half of an exchange). */
export function ReturnReceiptView({ data }: { data: ReturnReceiptData }) {
  const t = useTranslations("pos.returnReceipt");
  const tPay = useTranslations("pos.methods");
  const locale = useLocale() as Locale;
  const row = "flex justify-between gap-2";
  const r = data.ret;
  const number = r.serverReceiptNumber ?? r.receiptNumber;
  return (
    <div className="receipt mx-auto w-[72mm] bg-white p-[2mm] font-sans text-[12px] leading-snug text-black">
      <div className="text-center">
        <div className="text-[15px] font-bold">{data.orgName}</div>
        <div>{data.storeName}</div>
        {data.storePhone && <div dir="ltr">{data.storePhone}</div>}
        <div className="mt-1 text-[14px] font-bold">{r.kind === "exchange" ? t("exchangeTitle") : t("title")}</div>
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      <div className={row}>
        <span>{t("number")}</span>
        <span dir="ltr" className="font-semibold">
          {number}
        </span>
      </div>
      <div className={row}>
        <span>{t("original")}</span>
        <span dir="ltr">{r.originalReceiptNumber ?? t("noReceipt")}</span>
      </div>
      <div className={row}>
        <span>{t("date")}</span>
        <span>{formatDateTime(r.createdAt, locale, { dateStyle: "short", timeStyle: "short" })}</span>
      </div>
      <div className={row}>
        <span>{t("cashier")}</span>
        <span>{[data.registerName, r.memberName].filter(Boolean).join(" · ")}</span>
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      {r.lines.map((l, i) => (
        <div key={i} className="mb-1">
          <div className="font-medium">
            {l.name}
            {l.disposition === "damaged" && <span> ({t("damaged")})</span>}
          </div>
          <div className={row}>
            <span>{formatQuantity(l.quantity, l.sellBy, locale)}</span>
            <span dir="ltr">−{amount(l.amount, locale)}</span>
          </div>
        </div>
      ))}
      <hr className="my-1.5 border-dashed border-black" />
      <div className={`${row} my-1 text-[16px] font-bold`}>
        <span>{t("total")}</span>
        <span>{formatEgp(r.total, locale)}</span>
      </div>
      {r.refunds.map((f, i) => (
        <div key={i} className={row}>
          <span>{tPay(f.method)}</span>
          <span>{amount(f.amount, locale)}</span>
        </div>
      ))}
      {r.approverName && <div className="mt-1">{t("approvedBy", { name: r.approverName })}</div>}
      <ReceiptBarcode value={number} />
    </div>
  );
}
