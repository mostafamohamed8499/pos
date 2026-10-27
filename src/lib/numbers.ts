/**
 * Normalizes typed numbers: trims, maps Arabic-Indic / Persian digits to 0-9 and the
 * Arabic decimal separator or a comma to ".", and accepts a leading "." (".5" → "0.5").
 * A comma followed by exactly three digits ("1,500") is ambiguous (thousands or decimal?),
 * so it is left in place and the caller's pattern rejects it.
 */
export function normalizeNumberInput(input: string): string {
  const s = input
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".");
  const decimalComma = /^-?\d*,\d+$/.test(s) && !/,\d{3}$/.test(s) ? s.replace(",", ".") : s;
  return decimalComma.replace(/^(-?)\./, "$10.");
}
