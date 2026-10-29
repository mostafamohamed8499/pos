"use client";

import { useTranslations } from "next-intl";
import { MonitorSmartphoneIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useRegisterLock } from "../register-lock";
import { SellApp, type TillSession } from "./sell-app";

/** Shows the sell screen only in the one tab that holds this register (see register-lock.ts). */
export function TillGuard({ registerId, registerName, session }: { registerId: string; registerName: string; session: TillSession }) {
  const t = useTranslations("pos.tab");
  const { state, takeOver } = useRegisterLock(registerId);

  if (state === "active") return <SellApp registerId={registerId} session={session} />;
  if (state === "checking") {
    return (
      <div className="flex h-dvh items-center justify-center text-sm text-muted-foreground" aria-busy>
        {t("checking")}
      </div>
    );
  }
  const lost = state === "lost";
  return (
    <div className="flex h-dvh items-center justify-center p-4">
      <Card className="w-full max-w-md" role="alert">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MonitorSmartphoneIcon className="size-5" />
            {lost ? t("lostTitle") : t("busyTitle")}
          </CardTitle>
          <CardDescription>
            {lost ? t("lostDescription", { register: registerName }) : t("busyDescription", { register: registerName })}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Button size="lg" onClick={takeOver}>
            {t("useHere")}
          </Button>
          <p className="text-sm text-muted-foreground">{t("useHereHint")}</p>
        </CardContent>
      </Card>
    </div>
  );
}
