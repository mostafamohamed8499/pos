import { code128Widths } from "@/lib/code128";
import { toBitmap, type Bitmap } from "@/lib/escpos";
import { PRINT_DOTS } from "@/lib/print-settings";
import type { Block, PrintDoc } from "./doc";

// A PrintDoc as a 1-bit image at the printer's resolution (203 dpi = 8 dots per mm). Text is drawn
// by the browser's canvas, which shapes Arabic and orders mixed Arabic / Latin / digits itself.
// layout() is pure (it only needs a text measurer), so it is unit-tested without a canvas.

const DOTS_PER_MM = 8;
/** CSS px (at 96 dpi) → printer dots. */
const PX_TO_DOTS = (DOTS_PER_MM * 25.4) / 96;
const LINE_HEIGHT = 1.3;
const BASE_SIZE = 12;
/** A little air inside the printable width: some printers clip the outermost dots. */
const PAD = 8;
const GAP = 12;

export type Measure = (text: string, font: string) => number;

export type Op =
  | { kind: "text"; text: string; font: string; x: number; y: number; align: "left" | "right" | "center"; direction: "rtl" | "ltr" }
  | { kind: "rect"; x: number; y: number; w: number; h: number }
  | { kind: "image"; src: string; x: number; y: number; w: number; h: number };

export type Layout = { width: number; height: number; ops: Op[] };

export type ImageSizes = Record<string, { width: number; height: number }>;

export function fontFor(sizePx: number, bold: boolean, family: string) {
  return `${bold ? 700 : 400} ${Math.round(sizePx * PX_TO_DOTS)}px ${family}`;
}

/** Greedy wrap on spaces; a word wider than the line is broken by characters. */
export function wrapText(text: string, font: string, maxWidth: number, measure: Measure): string[] {
  const out: string[] = [];
  let line = "";
  const push = (word: string) => {
    if (measure(word, font) <= maxWidth) {
      line = word;
      return;
    }
    let part = "";
    for (const ch of word) {
      if (part && measure(part + ch, font) > maxWidth) {
        out.push(part);
        part = ch;
      } else part += ch;
    }
    line = part;
  };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!line) push(word);
    else if (measure(`${line} ${word}`, font) <= maxWidth) line += ` ${word}`;
    else {
      out.push(line);
      push(word);
    }
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

export function layout(doc: PrintDoc, measure: Measure, family: string, images: ImageSizes = {}): Layout {
  const width = PRINT_DOTS[doc.width];
  const inner = width - 2 * PAD;
  const startSide = doc.dir === "rtl" ? "right" : "left";
  const endSide = doc.dir === "rtl" ? "left" : "right";
  const edge = (side: "left" | "right") => (side === "left" ? PAD : width - PAD);
  const ops: Op[] = [];
  let y = PAD;

  const lineHeight = (size: number) => Math.round(size * PX_TO_DOTS * LINE_HEIGHT);
  const text = (t: string, font: string, size: number, align: "left" | "right" | "center", direction: "rtl" | "ltr") => {
    const x = align === "center" ? width / 2 : edge(align);
    // Baseline: about 80% down the line box.
    ops.push({ kind: "text", text: t, font, x, y: y + Math.round(lineHeight(size) * 0.78), align, direction });
  };

  for (const b of doc.blocks as Block[]) {
    switch (b.type) {
      case "text": {
        const size = b.size ?? BASE_SIZE;
        const font = fontFor(size, !!b.bold, family);
        const align = b.align === "center" ? "center" : startSide;
        for (const l of wrapText(b.text, font, inner, measure)) {
          text(l, font, size, align, b.ltr ? "ltr" : doc.dir);
          y += lineHeight(size);
        }
        break;
      }
      case "row": {
        const size = b.size ?? BASE_SIZE;
        const font = fontFor(size, !!b.bold, family);
        const endDir = b.endLtr ? "ltr" : doc.dir;
        const endWidth = measure(b.end, font);
        if (measure(b.start, font) + GAP + endWidth <= inner) {
          text(b.start, font, size, startSide, doc.dir);
          text(b.end, font, size, endSide, endDir);
          y += lineHeight(size);
        } else {
          // Too long for one line: the label wraps, the value closes the block at the end edge.
          for (const l of wrapText(b.start, font, inner, measure)) {
            text(l, font, size, startSide, doc.dir);
            y += lineHeight(size);
          }
          for (const l of wrapText(b.end, font, inner, measure)) {
            text(l, font, size, endSide, endDir);
            y += lineHeight(size);
          }
        }
        break;
      }
      case "rule": {
        y += 8;
        for (let x = PAD; x < width - PAD; x += 14) ops.push({ kind: "rect", x, y, w: Math.min(8, width - PAD - x), h: 2 });
        y += 2 + 8;
        break;
      }
      case "space":
        y += Math.round(b.mm * DOTS_PER_MM);
        break;
      case "image": {
        const natural = images[b.src];
        if (!natural) break;
        const scale = Math.min(1, inner / natural.width);
        const w = Math.round(natural.width * scale);
        const h = Math.round(natural.height * scale);
        ops.push({ kind: "image", src: b.src, x: Math.round((width - w) / 2), y, w, h });
        y += h;
        break;
      }
      case "barcode": {
        const widths = code128Widths(b.value);
        const modules = widths.reduce((a, w) => a + w, 0);
        // Whole dots per module (crisp bars), as wide as fits: 1-dot bars (0.125 mm) scan badly.
        // The paper's own unprinted margins (4–5 mm each side) are the quiet zone.
        const unit = Math.max(1, Math.min(3, Math.floor(inner / modules)));
        const h = 12 * DOTS_PER_MM;
        let x = Math.round((width - modules * unit) / 2);
        widths.forEach((w, i) => {
          if (i % 2 === 0) ops.push({ kind: "rect", x, y, w: w * unit, h });
          x += w * unit;
        });
        y += h + 4;
        break;
      }
      case "signature": {
        y += 6 * DOTS_PER_MM;
        ops.push({ kind: "rect", x: PAD, y, w: inner, h: 2 });
        y += 2 + 6;
        const font = fontFor(BASE_SIZE, false, family);
        text(b.label, font, BASE_SIZE, "center", doc.dir);
        y += lineHeight(BASE_SIZE);
        break;
      }
      case "ruler": {
        // Dot 0 and the last dot of the printable width: if either edge mark is missing, the width is wrong.
        const h = 3 * DOTS_PER_MM;
        ops.push({ kind: "rect", x: 0, y, w: 8, h }, { kind: "rect", x: width - 8, y, w: 8, h });
        ops.push({ kind: "rect", x: 0, y, w: width, h: 2 }, { kind: "rect", x: 0, y: y + h - 2, w: width, h: 2 });
        y += h + 6;
        break;
      }
    }
  }
  return { width, height: y + PAD, ops };
}

// --- Browser side: fonts, images, canvas -------------------------------------------------------

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** The page's own UI font (IBM Plex Sans Arabic in Arabic), so the printout matches the screen. */
function pageFontFamily() {
  return getComputedStyle(document.body).fontFamily || "sans-serif";
}

/** Draws the document and returns it as printer dots. Browser only. */
export async function rasterize(doc: PrintDoc): Promise<Bitmap> {
  const family = pageFontFamily();
  // The web font must be ready before measuring, or the canvas falls back to a system face.
  const sample = doc.blocks.map((b) => (b.type === "text" ? b.text : b.type === "row" ? b.start + b.end : "")).join(" ");
  await Promise.allSettled([
    document.fonts.load(fontFor(BASE_SIZE, false, family), sample || "a"),
    document.fonts.load(fontFor(BASE_SIZE, true, family), sample || "a"),
  ]);

  const sources = [...new Set(doc.blocks.flatMap((b) => (b.type === "image" ? [b.src] : [])))];
  const loaded = new Map<string, HTMLImageElement>();
  for (const src of sources) {
    const img = await loadImage(src);
    if (img) loaded.set(src, img);
  }
  const sizes: ImageSizes = {};
  loaded.forEach((img, src) => (sizes[src] = { width: img.naturalWidth, height: img.naturalHeight }));

  const scratch = document.createElement("canvas").getContext("2d")!;
  const measure: Measure = (text, font) => {
    scratch.font = font;
    return scratch.measureText(text).width;
  };
  const plan = layout(doc, measure, family, sizes);

  const canvas = document.createElement("canvas");
  canvas.width = plan.width;
  canvas.height = plan.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, plan.width, plan.height);
  ctx.fillStyle = "#000";
  ctx.imageSmoothingEnabled = false;
  for (const op of plan.ops) {
    if (op.kind === "rect") ctx.fillRect(op.x, op.y, op.w, op.h);
    else if (op.kind === "image") {
      const img = loaded.get(op.src);
      if (img) ctx.drawImage(img, op.x, op.y, op.w, op.h);
    } else {
      ctx.font = op.font;
      ctx.direction = op.direction;
      ctx.textAlign = op.align;
      ctx.textBaseline = "alphabetic";
      ctx.fillText(op.text, op.x, op.y);
    }
  }
  return toBitmap(ctx.getImageData(0, 0, plan.width, plan.height).data, plan.width, plan.height);
}
