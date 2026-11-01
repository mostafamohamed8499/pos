"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { formatEgp } from "@/lib/money";

/** A pay-in, pay-out or expense slip: kept in the drawer (or with the supplier's receipt). */
export type CashSlipData = {
  orgName: string;
  storeName: string;
  registerName: string;
  kind: "pay_in" | "pay_out" | "expense";
  amount: number;
  reason: string;
  memberName: string | null;
  approverName: string | null;
  at: string;
  /** The movement's key, so a slip can be matched to its row on /shifts. */
  ref: string;
};

export function CashSlipView({ data }: { data: CashSlipData }) {
  const t = useTranslations("pos.cashSlip");
  const tKinds = useTranslations("pos.cash.kinds");
  const locale = useLocale() as Locale;
  const row = "flex justify-between gap-2";
  return (
    <div className="receipt mx-auto w-[72mm] bg-white p-[2mm] font-sans text-[12px] leading-snug text-black">
      <div className="text-center">
        <div className="text-[15px] font-bold">{data.orgName}</div>
        <div>{data.storeName}</div>
        <div className="mt-1 text-[14px] font-bold">{t("title", { kind: tKinds(data.kind) })}</div>
      </div>
      <hr className="my-1.5 border-dashed border-black" />
      <div className={`${row} my-1 text-[16px] font-bold`}>
        <span>{t("amount")}</span>
        <span>{formatEgp(data.amount, locale)}</span>
      </div>
      <div className={row}>
        <span>{t("reason")}</span>
        <span className="text-end">{data.reason}</span>
      </div>
      <div className={row}>
        <span>{t("date")}</span>
        <span>{formatDateTime(data.at, locale, { dateStyle: "short", timeStyle: "short" })}</span>
      </div>
      <div className={row}>
        <span>{t("by")}</span>
        <span>{[data.registerName, data.memberName].filter(Boolean).join(" · ")}</span>
      </div>
      {data.approverName && (
        <div className={row}>
          <span>{t("approvedBy")}</span>
          <span>{data.approverName}</span>
        </div>
      )}
      <div className="mt-6 border-t border-black pt-1 text-center">{t("signature")}</div>
      <div dir="ltr" className="mt-1 text-center text-[10px]">
        {data.ref.slice(0, 8).toUpperCase()}
      </div>
    </div>
  );
}
