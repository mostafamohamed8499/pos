import { redirect } from "next/navigation";
import { OpenShiftCard } from "@/features/pos/components/setup";
import { SellScreenLoader } from "@/features/pos/components/sell-screen-loader";
import { loadPosState } from "@/features/pos/queries";
import { requireAppContext } from "@/lib/auth";

export default async function SellPage() {
  const ctx = await requireAppContext();
  const state = await loadPosState(ctx);
  if (state.status === "setup") redirect("/sell/setup");
  if (state.status === "noShift") {
    return <OpenShiftCard registerId={state.register.id} registerName={state.register.name} storeName={state.storeName} />;
  }
  // Remount on register, shift or user change: the open cart belongs to the signed-in user.
  return <SellScreenLoader key={`${state.pos.register.id}:${state.pos.shift.id}:${state.pos.user.id}`} pos={state.pos} />;
}
