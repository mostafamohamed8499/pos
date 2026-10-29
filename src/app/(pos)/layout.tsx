import { requireAppContext } from "@/lib/auth";

// Full-screen POS shell: no sidebar, the sell screen draws its own top bar.
export default async function PosLayout({ children }: LayoutProps<"/">) {
  await requireAppContext();
  return <div className="flex min-h-dvh flex-1 flex-col">{children}</div>;
}
