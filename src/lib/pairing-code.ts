// Till pairing codes: 8 Crockford base32 characters (no I, L, O, U), shown as XXXX-XXXX.
// Same normalisation as public.redeem_pairing_code: case, spaces and dashes don't matter,
// O reads as 0 and I/L as 1.

const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** The 8-character code, or null if the input can't be one. */
export function normalizePairingCode(input: string): string | null {
  const code = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return CODE.test(code) ? code : null;
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
