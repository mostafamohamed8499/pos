import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { requireBackOffice } from "@/lib/auth";

// Billing stays reachable while the subscription is paused (the (app) layout sends owners here).
export default async function BillingLayout({ children }: LayoutProps<"/">) {
  const ctx = await requireBackOffice();
  if (ctx.role !== "owner") redirect("/");
  return <AppShell ctx={ctx}>{children}</AppShell>;
}
