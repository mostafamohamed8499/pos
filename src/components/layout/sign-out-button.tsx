"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { LogOutIcon } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { signOut } from "@/features/auth/actions";
import { unsyncedCounts } from "@/features/pos/offline/db";

/**
 * Sign-out, refused while this device still holds sales the server doesn't have: offline, nobody
 * could sign in again to send them, and they'd sit on the device until someone does.
 */
export function SignOutButton({
  labelClassName,
  beforeSignOut,
  onSyncNow,
}: {
  labelClassName?: string;
  /** Runs right before signing out (the till parks the open cart). */
  beforeSignOut?: () => Promise<void> | void;
  /** On the till: sync now from the warning. Elsewhere the warning links to the till. */
  onSyncNow?: () => void;
}) {
  const t = useTranslations("common");
  const tSync = useTranslations("pos.sync");
  const form = useRef<HTMLFormElement>(null);
  const [blocked, setBlocked] = useState<{ pending: number; failed: number } | null>(null);
  const [checking, setChecking] = useState(false);

  async function attempt() {
    setChecking(true);
    try {
      const counts = await unsyncedCounts();
      if (counts.pending + counts.failed > 0) return setBlocked(counts);
      await beforeSignOut?.();
      form.current?.requestSubmit();
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <form ref={form} action={signOut}>
        <Button type="button" variant="ghost" size="sm" onClick={attempt} disabled={checking}>
          <LogOutIcon className="rtl:-scale-x-100" />
          <span className={labelClassName}>{t("signOut")}</span>
        </Button>
      </form>
      <AlertDialog open={!!blocked} onOpenChange={(o) => !o && setBlocked(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tSync("signOutBlockedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tSync("signOutBlockedDescription", {
                pending: String(blocked?.pending ?? 0),
                failed: String(blocked?.failed ?? 0),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("close")}</AlertDialogCancel>
            {onSyncNow ? (
              <Button
                onClick={() => {
                  setBlocked(null);
                  onSyncNow();
                }}
              >
                {tSync("syncNow")}
              </Button>
            ) : (
              <Button asChild>
                <Link href="/sell">{tSync("openTill")}</Link>
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
