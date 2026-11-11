import { code128Encodable, code128Widths } from "@/lib/code128";

/** The receipt number as a Code 128 barcode (black bars on white, 10-module quiet zones). */
export function ReceiptBarcode({ value, widthMm = 60 }: { value: string; widthMm?: number }) {
  if (!code128Encodable(value)) return null;
  const widths = code128Widths(value);
  const total = widths.reduce((a, w) => a + w, 0) + 20;
  let x = 10;
  const bars: Array<{ x: number; w: number }> = [];
  widths.forEach((w, i) => {
    if (i % 2 === 0) bars.push({ x, w });
    x += w;
  });
  return (
    <svg
      className="mx-auto block h-[12mm]"
      style={{ width: `${widthMm}mm` }}
      viewBox={`0 0 ${total} 40`}
      preserveAspectRatio="none"
      role="img"
      aria-label={value}
      shapeRendering="crispEdges"
    >
      <rect width={total} height={40} fill="white" />
      {bars.map((b, i) => (
        <rect key={i} x={b.x} y={0} width={b.w} height={40} fill="black" />
      ))}
    </svg>
  );
}
