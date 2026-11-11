// Code 128 for receipt numbers, so a till's scanner can read a receipt back for a return.
// Set B covers ASCII 32–126 (receipt numbers are A–Z, 0–9, '-' and '/'); long runs of digits switch
// to set C (two digits per symbol), which keeps the barcode short enough for 2-dot bars on 58 mm
// paper. Each symbol is six alternating bar/space widths in modules (11 modules); the stop symbol
// has seven (13 modules).

const PATTERNS = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232",
];
const START_B = 104;
const STOP = "2331112";

export function code128Encodable(text: string): boolean {
  return text.length > 0 && text.length <= 80 && /^[\x20-\x7e]+$/.test(text);
}

const CODE_C = 99;
const CODE_B = 100;

/** Symbol values after the start symbol: set B, with set C for digit runs where that is shorter. */
export function code128Values(text: string): number[] {
  const values: number[] = [];
  let inC = false;
  let i = 0;
  while (i < text.length) {
    let run = 0;
    while (i + run < text.length && text[i + run] >= "0" && text[i + run] <= "9") run++;
    if (inC) {
      if (run >= 2) {
        values.push(Number(text.slice(i, i + 2)));
        i += 2;
      } else {
        values.push(CODE_B);
        inC = false;
      }
      continue;
    }
    // Worth the switch symbol: 4+ digits at the end, 6+ in the middle (it has to switch back).
    if (run >= 6 || (run >= 4 && i + run === text.length)) {
      if (run % 2 === 1) values.push(text.charCodeAt(i++) - 32);
      values.push(CODE_C);
      inC = true;
      continue;
    }
    values.push(text.charCodeAt(i++) - 32);
  }
  return values;
}

/** Bar/space widths in modules, starting with a bar (quiet zones not included). */
export function code128Widths(text: string): number[] {
  if (!code128Encodable(text)) throw new RangeError("not encodable in Code 128 set B");
  const values = code128Values(text);
  const check = values.reduce((sum, v, i) => sum + v * (i + 1), START_B) % 103;
  const symbols = [PATTERNS[START_B], ...values.map((v) => PATTERNS[v]), PATTERNS[check], STOP];
  return symbols.join("").split("").map(Number);
}

export const CODE128_PATTERNS = PATTERNS;
