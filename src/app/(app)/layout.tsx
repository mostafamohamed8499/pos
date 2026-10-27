import { getTranslations } from "next-intl/server";
import { LogOutIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LocaleSwitcher } from "@/components/layout/locale-switcher";
import { signOut } from "@/features/auth/actions";
import { requireAppContext } from "@/lib/auth";

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const ctx = await requireAppContext();
  const t = await getTranslations("common");

  return (
    <div className="flex min-h-svh flex-col">
      <header className="flex items-center justify-between gap-4 border-b px-4 py-2">
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-semibold">{ctx.org.name}</span>
          {ctx.store && (
            <span className="truncate text-xs text-muted-foreground">{ctx.store.name}</span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <LocaleSwitcher />
          <form action={signOut}>
            <Button type="submit" variant="ghost" size="sm">
              <LogOutIcon className="rtl:-scale-x-100" />
              {t("signOut")}
            </Button>
          </form>
        </div>
      </header>
      <main className="flex-1 p-4">{children}</main>
    </div>
  );
}
