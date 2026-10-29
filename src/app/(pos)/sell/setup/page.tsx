import { cookies } from "next/headers";
import { RegisterSetup } from "@/features/pos/components/setup";
import { listRegisters, POS_REGISTER_COOKIE } from "@/features/pos/queries";
import { requireAppContext } from "@/lib/auth";

export default async function RegisterSetupPage() {
  const ctx = await requireAppContext();
  const stores = await listRegisters(ctx);
  const current = (await cookies()).get(POS_REGISTER_COOKIE)?.value ?? null;
  return <RegisterSetup stores={stores} currentRegisterId={current} canEdit={ctx.canEdit} />;
}
