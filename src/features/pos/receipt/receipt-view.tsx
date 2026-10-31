"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDateTime, formatNumber } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { formatQuantity } from "@/lib/quantity";
import { ReceiptBarcode } from "./barcode";
import type { ReceiptData } from "./receipt-data";

/** Amount without the currency sign, for receipt columns. */
function amount(piasters: number, locale: Locale) {
  return formatNumber(piasters / 100, locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 80 mm thermal receipt (72 mm printable). Monochrome, no images, large total. */
export function ReceiptView({ data }: { data: ReceiptData }) {
  const t = useTranslations("pos.receipt");
  const tPay = useTranslations("pos.methods");
  const locale = useLocale() as Locale;
  const row = "flex justify-between gap-2";

  return (
    <div className="receipt mx-auto w-[72mm] bg-white p-[2mm] font-sans text-[12px] leading-snug text-black">
      <div className="text-center">
        <div className="text-[15px] font-bold">{data.orgName}</div>
        <div>{data.storeName}</div>
        {data.storeAddress && <div>{data.storeAddress}</div>}
        {data.storePhone && <div dir="ltr">{data.storePhone}</div>}
        {data.header && <div className="mt-1 whitespace-pre-line">{data.header}</div>}
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      {data.voided && <div className="text-center text-[14px] font-bold">{t("voided")}</div>}
      <div className={row}>
        <span>{t("number")}</span>
        <span dir="ltr" className="font-semibold">
          {data.receiptNumber}
        </span>
      </div>
      {data.completedAt && (
        <div className={row}>
          <span>{t("date")}</span>
          <span>{formatDateTime(data.completedAt, locale, { dateStyle: "short", timeStyle: "short" })}</span>
        </div>
      )}
      {(data.registerName || data.sellerName) && (
        <div className={row}>
          <span>{t("cashier")}</span>
          <span>{[data.registerName, data.sellerName].filter(Boolean).join(" · ")}</span>
        </div>
      )}
      {data.customer && (
        <div className={row}>
          <span>{t("customer")}</span>
          <span>
            {data.customer.name}
            {data.customer.phone && <span dir="ltr"> {data.customer.phone}</span>}
          </span>
        </div>
      )}
      <hr className="my-1.5 border-dashed border-black" />
      {data.lines.map((l, i) => (
        <div key={i} className="mb-1">
          <div className="font-medium">{l.name}</div>
          <div className={row}>
            <span>
              {formatQuantity(l.quantity, l.sellBy, locale)} × {amount(l.unitPrice, locale)}
              {l.sellBy === "weight" && ` / ${t("perKg")}`}
            </span>
            <span>{amount(l.gross, locale)}</span>
          </div>
          {l.discount > 0 && (
            <div className={row}>
              <span>{t("discount")}</span>
              <span dir="ltr">−{amount(l.discount, locale)}</span>
            </div>
          )}
        </div>
      ))}
      <hr className="my-1.5 border-dashed border-black" />
      <div className={row}>
        <span>{t("subtotal")}</span>
        <span>{amount(data.subtotal, locale)}</span>
      </div>
      {data.discountTotal > 0 && (
        <div className={row}>
          <span>{t("discountTotal")}</span>
          <span dir="ltr">−{amount(data.discountTotal, locale)}</span>
        </div>
      )}
      {data.taxTotal > 0 && (
        <div className={row}>
          <span>{t("tax")}</span>
          <span>{amount(data.taxTotal, locale)}</span>
        </div>
      )}
      <div className={`${row} my-1 text-[16px] font-bold`}>
        <span>{t("total")}</span>
        <span>{formatEgp(data.total, locale)}</span>
      </div>
      {data.payments.map((p, i) => (
        <div key={i} className={row}>
          <span>
            {tPay(p.method)}
            {p.reference && <span dir="ltr"> ({p.reference})</span>}
          </span>
          <span>{amount(p.tendered ?? p.amount, locale)}</span>
        </div>
      ))}
      {data.changeDue > 0 && (
        <div className={`${row} font-semibold`}>
          <span>{t("change")}</span>
          <span>{amount(data.changeDue, locale)}</span>
        </div>
      )}
      <hr className="my-1.5 border-dashed border-black" />
      <div className="text-center whitespace-pre-line">{data.footer || t("thanks")}</div>
      {/* Scanned back at the till for a return. */}
      <ReceiptBarcode value={data.receiptNumber} />
    </div>
  );
}
