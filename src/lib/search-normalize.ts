/**
 * Mirrors private.normalize_search() in the database (migration 0011): lowercase,
 * strip tashkeel/tatweel, unify alef/hamza/teh marbuta/alef maqsura forms, Western digits.
 * Keep the two in sync; tests/unit/search-normalize.test.ts pins the behaviour.
 */
export function normalizeSearch(text: string): string {
  return text
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .toLowerCase();
}
