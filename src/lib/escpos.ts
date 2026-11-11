// ESC/POS bytes for a thermal receipt printer: raster images (so Arabic prints on printers with no
// Arabic code page), feed, cut, the cash drawer kick and real-time status. Pure: no DOM, no USB.

/** 1 bit per dot, rows padded to whole bytes, most significant bit first, 1 = black. */
export type Bitmap = { width: number; height: number; data: Uint8Array };

const ESC = 0x1b;
const GS = 0x1d;
const DLE = 0x10;
const EOT = 0x04;

/** Rows per GS v 0 command: small bands keep cheap printers' buffers from overflowing. */
export const BAND_ROWS = 128;

export function bytesPerRow(width: number) {
  return Math.ceil(width / 8);
}

/** RGBA pixels (a canvas) → 1-bit. Dark and opaque enough = black. */
export function toBitmap(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, threshold = 140): Bitmap {
  const stride = bytesPerRow(width);
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const alpha = rgba[i + 3] / 255;
      // Over white paper.
      const luminance = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) * alpha + 255 * (1 - alpha);
      if (luminance < threshold) data[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { width, height, data };
}

export function init(): Uint8Array {
  return Uint8Array.of(ESC, 0x40);
}

/** GS v 0: the bitmap in bands, top to bottom. */
export function raster(bitmap: Bitmap): Uint8Array {
  const stride = bytesPerRow(bitmap.width);
  const bands = Math.ceil(bitmap.height / BAND_ROWS);
  const out = new Uint8Array(bitmap.data.length + bands * 8);
  let o = 0;
  for (let top = 0; top < bitmap.height; top += BAND_ROWS) {
    const rows = Math.min(BAND_ROWS, bitmap.height - top);
    out.set([GS, 0x76, 0x30, 0, stride & 0xff, stride >> 8, rows & 0xff, rows >> 8], o);
    o += 8;
    out.set(bitmap.data.subarray(top * stride, (top + rows) * stride), o);
    o += rows * stride;
  }
  return out;
}

/** ESC d n: print and feed n lines. */
export function feed(lines: number): Uint8Array {
  return Uint8Array.of(ESC, 0x64, Math.max(0, Math.min(255, Math.round(lines))));
}

/** GS V 66 0: feed to the cutter, then a partial cut. */
export function cut(): Uint8Array {
  return Uint8Array.of(GS, 0x56, 0x42, 0);
}

/**
 * ESC p m t1 t2: a pulse on the drawer connector. Pin 2 → m = 0, pin 5 → m = 1.
 * t1 (on) and t2 (off) are in units of 2 ms; the off time is fixed at 500 ms.
 */
export function drawerKick(pin: 2 | 5, pulseMs: number): Uint8Array {
  const on = Math.max(1, Math.min(255, Math.round(pulseMs / 2)));
  return Uint8Array.of(ESC, 0x70, pin === 5 ? 1 : 0, on, 250);
}

/** After the last image: with a cutter, cut; without, feed far enough to tear by hand. */
export function finish(autoCut: boolean): Uint8Array {
  return autoCut ? cut() : feed(5);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** One printout: reset, image, then cut or feed. */
export function receiptBytes(bitmap: Bitmap, autoCut: boolean): Uint8Array {
  return concat(init(), raster(bitmap), finish(autoCut));
}

// --- Real-time status (DLE EOT n) -------------------------------------------------------------

/** 2 = offline cause (cover, error), 4 = paper sensor. Each answers with one byte. */
export function statusQuery(n: 2 | 4): Uint8Array {
  return Uint8Array.of(DLE, EOT, n);
}

/** Every status byte has bits 1 and 4 set and bits 0 and 7 clear; anything else is noise. */
export function isStatusByte(b: number) {
  return (b & 0x93) === 0x12;
}

export type PrinterProblem = "paper_out" | "cover_open" | "error";

/** The answers to DLE EOT 2 and DLE EOT 4 (either may be missing) → what stops the printer, if anything. */
export function printerProblem(offline: number | null, paper: number | null): PrinterProblem | null {
  if (paper !== null && isStatusByte(paper) && (paper & 0x60) !== 0) return "paper_out";
  if (offline !== null && isStatusByte(offline)) {
    if (offline & 0x04) return "cover_open";
    if (offline & 0x20) return "paper_out";
    if (offline & 0x40) return "error";
  }
  return null;
}
