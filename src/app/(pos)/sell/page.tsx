import { redirect } from "next/navigation";
import { SellScreenLoader } from "@/features/pos/components/sell-screen-loader";
import { loadRegister } from "@/features/pos/queries";
import { requireAppContext } from "@/lib/auth";

// Online, this checks the device's register and the session; the till then runs from its own
// database. Offline, the service worker serves the last copy of this page and the till boots alone.
export default async function SellPage() {
  const ctx = await requireAppContext();
  const register = await loadRegister(ctx);
  if (!register) redirect("/sell/setup");
  return (
    <SellScreenLoader
      key={`${register.id}:${ctx.user.id}`}
      registerId={register.id}
      registerName={register.name}
      session={{
        userId: ctx.user.id,
        name: ctx.user.fullName ?? ctx.user.email,
        canForce: ctx.role !== "cashier",
        isDevice: ctx.isDevice,
      }}
    />
  );
}
