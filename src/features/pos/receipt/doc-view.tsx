"use client";

import { createContext, useContext, useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { DEFAULT_PRINT_SETTINGS, PRINT_MM, type PrintSettings } from "@/lib/print-settings";
import { ReceiptBarcode } from "./barcode";
import { buildDoc, type PosT } from "./build-doc";
import type { Block, PrintDoc, PrintJob } from "./doc";

/** The register's printer settings (paper width, logo, footer) for everything rendered below. */
export const PrintSettingsContext = createContext<PrintSettings>(DEFAULT_PRINT_SETTINGS);

export function usePrintSettings() {
  return useContext(PrintSettingsContext);
}

/** A job as the document every output draws. */
export function usePrintDoc(job: PrintJob): PrintDoc {
  const t = useTranslations("pos") as unknown as PosT;
  const locale = useLocale() as Locale;
  const settings = usePrintSettings();
  return useMemo(() => buildDoc(job, t, locale, settings), [job, t, locale, settings]);
}

function BlockView({ block, width, dir }: { block: Block; width: number; dir: "rtl" | "ltr" }) {
  const startSide = dir === "rtl" ? "right" : "left";
  switch (block.type) {
    case "text":
      return (
        <div
          dir={block.ltr ? "ltr" : undefined}
          style={{
            fontSize: block.size,
            fontWeight: block.bold ? 700 : undefined,
            // Latin text (a phone, a number) keeps the document's start edge.
            textAlign: block.align === "center" ? "center" : startSide,
          }}
        >
          {block.text}
        </div>
      );
    case "row":
      return (
        <div className="flex justify-between gap-2" style={{ fontSize: block.size, fontWeight: block.bold ? 700 : undefined }}>
          <span>{block.start}</span>
          <span dir={block.endLtr ? "ltr" : undefined} className="text-end">
            {block.end}
          </span>
        </div>
      );
    case "rule":
      return <hr className="my-1.5 border-dashed border-black" />;
    case "space":
      return <div style={{ height: `${block.mm}mm` }} />;
    case "image":
      // A data URL made in the browser at upload: next/image has nothing to optimise.
      // eslint-disable-next-line @next/next/no-img-element
      return <img src={block.src} alt="" className="mx-auto block max-w-full" style={{ imageRendering: "pixelated", maxHeight: "25mm" }} />;
    case "barcode":
      return <ReceiptBarcode value={block.value} widthMm={width === 80 ? 60 : 44} />;
    case "signature":
      return <div className="mt-6 border-t border-black pt-1 text-center">{block.label}</div>;
    case "ruler":
      return (
        <div className="my-1 flex h-[3mm] items-stretch justify-between border-y border-black">
          <span className="w-[1mm] bg-black" />
          <span className="w-[1mm] bg-black" />
        </div>
      );
  }
}

/** A thermal printout as HTML: 72 mm printable on an 80 mm roll, 48 mm on 58 mm. Monochrome. */
export function DocView({ doc }: { doc: PrintDoc }) {
  return (
    <div
      dir={doc.dir}
      className="receipt mx-auto bg-white p-[2mm] font-sans text-[12px] leading-snug text-black"
      style={{ width: `${PRINT_MM[doc.width]}mm` }}
    >
      {doc.blocks.map((b, i) => (
        <BlockView key={i} block={b} width={doc.width} dir={doc.dir} />
      ))}
    </div>
  );
}

/** On screen (dialogs) and in the browser print portal. */
export function PrintView({ job }: { job: PrintJob }) {
  return <DocView doc={usePrintDoc(job)} />;
}
