import { normalizeNumberInput } from "./numbers";

// Customer phones are stored as typed digits (customers.phone: ^\+?[0-9]{6,15}$).
// Egyptian mobiles are normalised to the local 11-digit form 01XXXXXXXXX so the
// same customer isn't added twice as +2010… and 010….

/** Normalises a typed phone, or returns null if it can't be a phone number. */
export function normalizePhone(input: string): string | null {
  const digits = normalizeNumberInput(input).replace(/[\s\-()]/g, "");
  if (!/^\+?\d{6,15}$/.test(digits)) return null;
  const egypt = digits.match(/^(?:\+20|0020|20)?0?(1[0125]\d{8})$/);
  if (egypt) return `0${egypt[1]}`;
  return digits;
}
