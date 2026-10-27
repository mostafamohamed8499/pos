import { getLocale } from "next-intl/server";
import { PRODUCT_COLUMNS } from "@/features/import-export/columns";
import { fileResponse, productExportRows } from "@/features/import-export/export";
import { requireEditor } from "@/lib/auth";

// Same columns as the import template: export → edit in Excel → import round-trips.
// Quantities are pieces or kg; money is EGP. RLS limits rows to the user's org.
export async function GET(request: Request) {
  // Owners/managers only: the file includes cost prices.
  const ctx = await requireEditor();
  const params = Object.fromEntries(new URL(request.url).searchParams);
  const format = params.format === "csv" ? "csv" : "xlsx";
  const rows = await productExportRows(ctx.store?.id ?? null, params);
  return fileResponse(rows, [...PRODUCT_COLUMNS], format, "products", (await getLocale()) === "ar");
}
