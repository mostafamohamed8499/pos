import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { LocaleSwitcher } from "@/components/layout/locale-switcher";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { requireSuperAdmin } from "@/lib/auth";

// The platform's own panel: separate from any shop, MFA (aal2) required.
export default async function AdminLayout({ children }: LayoutProps<"/">) {
  await requireSuperAdmin();
  const t = await getTranslations("admin");
  const links = [
    { href: "/admin", label: t("nav.overview") },
    { href: "/admin/payments", label: t("nav.payments") },
    { href: "/admin/orgs", label: t("nav.orgs") },
    { href: "/admin/plans", label: t("nav.plans") },
    { href: "/admin/settings", label: t("nav.settings") },
    { href: "/admin/emails", label: t("nav.emails") },
  ];
  return (
    <div className="min-h-svh bg-muted/30">
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b bg-background px-3 py-2">
        <span className="font-semibold">{t("title")}</span>
        <nav className="flex flex-1 flex-wrap gap-1 text-sm">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="rounded px-2 py-1 hover:bg-muted">
              {l.label}
            </Link>
          ))}
        </nav>
        <LocaleSwitcher />
        <SignOutButton labelClassName="max-sm:sr-only" />
      </header>
      <main className="mx-auto max-w-6xl p-3 sm:p-4">{children}</main>
    </div>
  );
}
