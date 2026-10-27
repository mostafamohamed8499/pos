// GTIN/EAN helpers. Generated codes (prefix "29") are assigned by the database
// (assign_variant_barcode trigger); this module validates what people type or import.

const GTIN_LENGTHS = new Set([8, 12, 13, 14]);

/** Check digit for the digits before it (EAN-8, UPC-A, EAN-13, GTIN-14 share one rule). */
export function gtinCheckDigit(body: string): number {
  if (!/^\d+$/.test(body)) throw new RangeError("GTIN body must be digits");
  let sum = 0;
  // Weights 3,1,3,1… from the rightmost body digit.
  for (let i = 0; i < body.length; i++) {
    const digit = Number(body[body.length - 1 - i]);
    sum += digit * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

export function ean13CheckDigit(first12: string): number {
  if (!/^\d{12}$/.test(first12)) throw new RangeError("EAN-13 needs exactly 12 digits before the check digit");
  return gtinCheckDigit(first12);
}

/** True for a 13-digit code with a correct check digit. */
export function isValidEan13(code: string): boolean {
  return /^\d{13}$/.test(code) && isValidGtin(code);
}

/** True for an 8/12/13/14-digit code whose last digit is its check digit. */
export function isValidGtin(code: string): boolean {
  return /^\d+$/.test(code) && GTIN_LENGTHS.has(code.length) && gtinCheckDigit(code.slice(0, -1)) === Number(code.at(-1));
}

/**
 * Barcodes we accept from users: 4-32 letters/digits/dashes (internal codes, Code128).
 * Numeric codes of a GTIN length (8/12/13/14) must have a valid check digit, and numeric
 * codes longer than 14 digits are rejected (they are almost always Excel precision loss).
 */
export function barcodeProblem(code: string): "format" | "checkDigit" | null {
  if (!/^[0-9A-Za-z-]{4,32}$/.test(code)) return "format";
  if (/^\d+$/.test(code)) {
    if (code.length > 14) return "format";
    if (GTIN_LENGTHS.has(code.length) && !isValidGtin(code)) return "checkDigit";
  }
  return null;
}
