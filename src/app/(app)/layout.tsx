import { cookies } from "next/headers";
import { getTranslations } from "next-intl/server";
import { LogOutIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { LocaleSwitcher } from "@/components/layout/locale-switcher";
import { StoreSwitcher } from "@/components/layout/store-switcher";
import { signOut } from "@/features/auth/actions";
import { requireAppContext } from "@/lib/auth";

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const ctx = await requireAppContext();
  const t = await getTranslations("common");
  const tNav = await getTranslations("nav");
  const sidebarCookie = (await cookies()).get("sidebar_state")?.value;
  const sidebarOpen = sidebarCookie !== "false";

  return (
    <TooltipProvider>
      <SidebarProvider defaultOpen={sidebarOpen}>
        <AppSidebar orgName={ctx.org.name} canEdit={ctx.canEdit} hasStoredPreference={sidebarCookie !== undefined} />
        <SidebarInset>
          <header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-background px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <SidebarTrigger label={tNav("menu")} />
              <StoreSwitcher stores={ctx.stores} activeId={ctx.store?.id ?? null} />
            </div>
            <div className="flex items-center gap-1">
              <LocaleSwitcher />
              <form action={signOut}>
                <Button type="submit" variant="ghost" size="sm">
                  <LogOutIcon className="rtl:-scale-x-100" />
                  <span className="max-sm:sr-only">{t("signOut")}</span>
                </Button>
              </form>
            </div>
          </header>
          <div className="flex-1 p-3 sm:p-4">{children}</div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
