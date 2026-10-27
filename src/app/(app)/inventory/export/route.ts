import { getLocale } from "next-intl/server";
import { INVENTORY_EXPORT_HEADER, fileResponse, inventoryExportRows } from "@/features/import-export/export";
import { requireAppContext } from "@/lib/auth";

export async function GET(request: Request) {
  const ctx = await requireAppContext();
  if (!ctx.store) return new Response("No branch", { status: 400 });
  const params = Object.fromEntries(new URL(request.url).searchParams);
  const format = params.format === "csv" ? "csv" : "xlsx";
  const rows = await inventoryExportRows(ctx.store.id, params);
  return fileResponse(rows, INVENTORY_EXPORT_HEADER, format, "inventory", (await getLocale()) === "ar");
}
