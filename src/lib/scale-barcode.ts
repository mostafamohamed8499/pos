import { ean13CheckDigit } from "./barcode";

// Scale-printed EAN-13 labels: {prefix}{PLU}{value}{check}. The value is grams or
// piasters depending on the store's format. Mirrors private.parse_scale_barcode and
// private.valid_scale_format (supabase/migrations/20261029000012_pos.sql).

export type ScaleFormat = { prefixes: string[]; plu_length: number; value: "weight" | "price" };

export type ScaleLabel = { plu: number; grams: number | null; price: number | null };

export const DEFAULT_SCALE_FORMAT: ScaleFormat = {
  prefixes: ["20", "21", "22", "23", "24", "25", "26", "27", "28"],
  plu_length: 5,
  value: "weight",
};

export function isValidScaleFormat(format: unknown): format is ScaleFormat {
  if (typeof format !== "object" || format === null) return false;
  const f = format as Record<string, unknown>;
  if (!Array.isArray(f.prefixes) || f.prefixes.length < 1 || f.prefixes.length > 10) return false;
  if (!Number.isInteger(f.plu_length) || (f.plu_length as number) < 4 || (f.plu_length as number) > 6) return false;
  if (f.value !== "weight" && f.value !== "price") return false;
  return f.prefixes.every((p) => {
    if (typeof p !== "string" || !/^2[0-8]?$/.test(p)) return false;
    const digits = 12 - p.length - (f.plu_length as number);
    return digits >= 4 && digits <= 6;
  });
}

/** Parses a label of the given format, or null (wrong length, prefix or check digit). */
export function parseScaleBarcode(code: string, format: ScaleFormat): ScaleLabel | null {
  if (!/^\d{13}$/.test(code) || String(ean13CheckDigit(code.slice(0, 12))) !== code[12]) return null;
  const prefix = [...format.prefixes]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .find((p) => code.startsWith(p));
  if (prefix === undefined) return null;
  const plu = Number(code.slice(prefix.length, prefix.length + format.plu_length));
  const value = Number(code.slice(prefix.length + format.plu_length, 12));
  return format.value === "weight" ? { plu, grams: value, price: null } : { plu, grams: null, price: value };
}
