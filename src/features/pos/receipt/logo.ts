import { LOGO_MAX_CHARS, LOGO_MAX_HEIGHT, LOGO_MAX_WIDTH } from "@/lib/print-settings";

// The shop's logo for receipts: made black-and-white once, in the browser, at upload. A thermal
// head only has "dot" and "no dot", so what the owner sees in the preview is what prints.

function monochrome(source: ImageBitmap, width: number, height: number, dither: boolean): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const image = ctx.getImageData(0, 0, width, height);
  const px = image.data;
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const value = gray[i] < 128 ? 0 : 255;
      if (dither) {
        // Floyd–Steinberg: keeps shading in photos and gradients.
        const error = gray[i] - value;
        if (x + 1 < width) gray[i + 1] += (error * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) gray[i + width - 1] += (error * 3) / 16;
          gray[i + width] += (error * 5) / 16;
          if (x + 1 < width) gray[i + width + 1] += error / 16;
        }
      }
      px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = value;
      px[i * 4 + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

/** An image file → a black-and-white PNG data URL small enough to travel with the register's settings. */
export async function makeReceiptLogo(file: File): Promise<string | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  let scale = Math.min(1, LOGO_MAX_WIDTH / bitmap.width, LOGO_MAX_HEIGHT / bitmap.height);
  // Dithered first (best looking); plain black/white compresses far better; then smaller.
  for (let attempt = 0; attempt < 6; attempt++) {
    const width = Math.max(8, Math.round(bitmap.width * scale));
    const height = Math.max(8, Math.round(bitmap.height * scale));
    for (const dither of [true, false]) {
      const url = monochrome(bitmap, width, height, dither);
      if (url.length <= LOGO_MAX_CHARS) return url;
    }
    scale *= 0.8;
  }
  return null;
}
