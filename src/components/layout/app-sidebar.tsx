"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { BoxesIcon, FolderTreeIcon, HomeIcon, PackageIcon, RefreshCwIcon, SettingsIcon, ShoppingCartIcon, TriangleAlertIcon, UploadIcon, type LucideIcon } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useDirection } from "@/components/ui/direction";

type NavItem = { href: string; label: string; icon: LucideIcon; editorOnly?: boolean };

export function AppSidebar({
  orgName,
  canEdit,
  hasStoredPreference,
}: {
  orgName: string;
  canEdit: boolean;
  /** True once the user has opened/collapsed the sidebar (cookie set). */
  hasStoredPreference: boolean;
}) {
  const t = useTranslations("nav");
  const pathname = usePathname();
  const dir = useDirection();
  const { setOpenMobile, setOpen } = useSidebar();

  // Tablet portrait: start as an icon rail unless the user already chose a state.
  // Viewport width is only known in the browser, so this syncs after mount.
  useEffect(() => {
    if (!hasStoredPreference && window.matchMedia("(max-width: 1023px)").matches) setOpen(false);
  }, [hasStoredPreference, setOpen]);

  const groups: Array<{ label: string; items: NavItem[] }> = [
    {
      label: "",
      items: [
        { href: "/", label: t("home"), icon: HomeIcon },
        { href: "/sell", label: t("sell"), icon: ShoppingCartIcon },
      ],
    },
    {
      label: t("catalog"),
      items: [
        { href: "/products", label: t("products"), icon: PackageIcon },
        { href: "/categories", label: t("categories"), icon: FolderTreeIcon },
        { href: "/products/import", label: t("import"), icon: UploadIcon, editorOnly: true },
      ],
    },
    {
      label: t("stock"),
      items: [
        { href: "/inventory", label: t("inventory"), icon: BoxesIcon },
        { href: "/inventory/low-stock", label: t("lowStock"), icon: TriangleAlertIcon },
      ],
    },
    {
      label: t("settings"),
      items: [
        { href: "/sync", label: t("sync"), icon: RefreshCwIcon, editorOnly: true },
        // Every member sets their own PIN here; the rest of the page is for owners/managers.
        { href: "/settings/pos", label: t("posSettings"), icon: SettingsIcon },
      ],
    },
  ];

  // Longest matching prefix wins, so /products/import doesn't also highlight /products.
  const allHrefs = groups.flatMap((g) => g.items.map((i) => i.href));
  const activeHref = allHrefs
    .filter((href) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`)))
    .sort((a, b) => b.length - a.length)[0];

  return (
    <Sidebar side={dir === "rtl" ? "right" : "left"} collapsible="icon" mobileTitle={t("menu")}>
      <SidebarHeader>
        <div className="truncate px-2 py-1 text-sm font-semibold group-data-[collapsible=icon]:hidden">
          {orgName}
        </div>
      </SidebarHeader>
      <SidebarContent>
        {groups.map((group, i) => (
          <SidebarGroup key={i}>
            {group.label && <SidebarGroupLabel>{group.label}</SidebarGroupLabel>}
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items
                  .filter((item) => canEdit || !item.editorOnly)
                  .map((item) => (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton asChild isActive={item.href === activeHref} tooltip={item.label}>
                        <Link href={item.href} onClick={() => setOpenMobile(false)}>
                          <item.icon />
                          <span>{item.label}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarRail label={t("menu")} />
    </Sidebar>
  );
}
