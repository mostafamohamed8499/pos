import { ImageResponse } from "next/og";

// Placeholder PWA icons rendered at build time. Replace with brand artwork once
// the product name is final.
const SIZES = ["192", "512", "maskable-512"] as const;

export function generateStaticParams() {
  return SIZES.map((size) => ({ size }));
}

export async function GET(_request: Request, ctx: RouteContext<"/icons/[size]">) {
  const { size } = await ctx.params;
  if (!(SIZES as readonly string[]).includes(size)) {
    return new Response("Not found", { status: 404 });
  }

  const maskable = size.startsWith("maskable");
  const px = maskable ? 512 : Number(size);

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#171717",
          borderRadius: maskable ? 0 : px * 0.2,
          color: "white",
          fontSize: px * (maskable ? 0.22 : 0.3),
          fontWeight: 700,
          letterSpacing: px * 0.01,
        }}
      >
        POS
      </div>
    ),
    { width: px, height: px },
  );
}
