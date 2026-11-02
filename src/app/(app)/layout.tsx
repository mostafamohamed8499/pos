import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { BillingBanner, PausedNotice } from "@/features/billing/components/billing-banner";
import { isRestricted, requireBackOffice } from "@/lib/auth";

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const ctx = await requireBackOffice();
  // A paused subscription: the owner goes to the billing page (its own layout), everyone else is told
  // to ask the owner. Nothing is deleted, and the tills handle their own block.
  if (isRestricted(ctx.subscription)) {
    if (ctx.role === "owner") redirect("/billing");
    return (
      <AppShell ctx={ctx}>
        <PausedNotice ctx={ctx} />
      </AppShell>
    );
  }
  return (
    <AppShell ctx={ctx} banner={<BillingBanner ctx={ctx} />}>
      {children}
    </AppShell>
  );
}
