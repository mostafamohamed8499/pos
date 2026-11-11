"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { maxDiscountBp } from "@/lib/permissions";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { CloudOffIcon, MonitorSmartphoneIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { bootTill, requestPersistence, type BootResult } from "../offline/boot";
import { deviceId as getDeviceId, getMeta, posDb, type MemberRow, type TillKeyRow } from "../offline/db";
import { useLive } from "../offline/hooks";
import { forgetKeys, unlockedKey } from "../offline/identity";
import { queueOpenShift } from "../offline/outbox";
import { SyncEngine } from "../offline/sync-engine";
import { TillContext, type Till } from "../offline/till-context";
import { transport } from "../offline/transport";
import type { PosContext } from "../types";
import { loadAutoPrint } from "../parked";
import { parsePrintSettings } from "@/lib/print-settings";
import { PrintSettingsContext } from "../receipt/doc-view";
import { usePrinting } from "../receipt/printer";
import type { ShiftReportData } from "../receipt/doc";
import { CloseShiftDialog } from "./close-shift-dialog";
import { LockScreen } from "./lock-screen";
import { SellScreen } from "./sell-screen";
import { OpenShiftCard } from "./setup";
import { ShiftReportDialog } from "./shift-report-dialog";

/** isDevice: a paired till's own session; it is no member of the till, someone always unlocks it. */
export type TillSession = { userId: string; name: string | null; canForce: boolean; isDevice?: boolean };

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";

/**
 * The till of one register, working from its own database: boots (claim + pull when online),
 * runs the sync engine, asks who is selling (PIN), opens a shift if needed, then sells.
 */
export function SellApp({ registerId, session }: { registerId: string; session: TillSession }) {
  const t = useTranslations("pos.offline");
  const db = useMemo(() => posDb(registerId), [registerId]);
  const deviceId = useMemo(() => getDeviceId(), []);
  const engine = useMemo(() => new SyncEngine(db, transport, { registerId, deviceId, appVersion: APP_VERSION }), [db, registerId, deviceId]);
  const [boot, setBoot] = useState<BootResult | null>(null);
  const [force, setForce] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [locked, setLocked] = useState(false);
  const [, setUnlocks] = useState(0);
  const [zReport, setZReport] = useState<ShiftReportData | null>(null);
  const [handover, setHandover] = useState(false);
  // The drawer just closed here (a handover): the next one usually opens with its count.
  const lastClosed = useLive(
    async () => {
      const c = await db.closedShifts.orderBy("closedAt").last();
      return c && Date.now() - Date.parse(c.closedAt) < 12 * 3_600_000 ? c : undefined;
    },
    [db],
    undefined,
  );

  useEffect(() => {
    let live = true;
    void bootTill(db, transport, { registerId, deviceId, force }).then((r) => live && setBoot(r));
    void requestPersistence(db);
    return () => {
      live = false;
    };
  }, [db, registerId, deviceId, force, attempt]);

  // The engine runs only in this tab (TillGuard holds the register's lock), once booted. A device that
  // lost its register (moved, deactivated) still sends what it sold: push only, no pull.
  useEffect(() => {
    if (!boot || boot.status === "needsOnline") return;
    engine.start(30_000, { pushOnly: boot.status !== "ready" });
    const wake = () => void engine.run();
    const onVisible = () => document.visibilityState === "visible" && wake();
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      engine.stop();
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [boot, engine]);

  useEffect(() => () => forgetKeys(), []);

  const config = useLive(() => db.config.get("register"), [db], undefined);
  // The register's printer settings come with the pull (defaults until the first one).
  const rawPrintSettings = config?.register.printSettings;
  const printLogo = useLive(() => getMeta<string | null>(db, "printLogo"), [db], undefined);
  // Compared by content: every pull rewrites the config row with an equal copy.
  const printSettingsKey = JSON.stringify(rawPrintSettings ?? null);
  const printSettings = useMemo(
    () => parsePrintSettings({ ...(JSON.parse(printSettingsKey) as Record<string, unknown> | null), logo: printLogo ?? null }),
    [printSettingsKey, printLogo],
  );
  const { printing, element: printElement } = usePrinting({ db, registerId, settings: printSettings });
  const printer = printing.manager;
  const loadedMembers = useLive<MemberRow[] | undefined>(() => db.members.toArray(), [db], undefined);
  const tillKeys = useLive(() => db.tillKeys.toArray(), [db], [] as TillKeyRow[]);
  // Owners/managers sign with the key enrolled on this till (their own keys are never pulled).
  const members = (loadedMembers ?? []).map((m) => {
    if (m.role === "cashier") return m;
    const key = tillKeys.find((k) => k.memberId === m.memberId);
    return { ...m, keyId: key?.keyId ?? null, wrapped: key?.wrapped ?? null };
  });
  const acting = useLive(() => db.session.get("acting"), [db], undefined);
  const categories = useLive(
    async () => (await db.categories.toArray()).filter((c) => c.isActive).sort((a, b) => a.sortOrder - b.sortOrder || a.nameAr.localeCompare(b.nameAr)),
    [db],
    [],
  );

  const sessionMember = members.find((m) => m.userId === session.userId) ?? null;
  // A new sign-in starts with its own user, whoever was selling under the previous one.
  const actingMember =
    (acting?.sessionUserId === session.userId && members.find((m) => m.memberId === acting.memberId)) || sessionMember;
  const lock = useCallback(() => {
    forgetKeys();
    setLocked(true);
  }, []);
  const onShiftClosed = useCallback(
    (z: ShiftReportData) => {
      setHandover(false);
      setZReport(z);
      if (loadAutoPrint()) void printer.print({ kind: "shift", data: z });
    },
    [printer],
  );

  if (!boot) return <Centered busy text={t("starting")} />;
  if (boot.status === "needsOnline") {
    return (
      <Message
        icon={<CloudOffIcon className="size-5" />}
        title={t("needsOnlineTitle")}
        description={t("needsOnlineDescription")}
        action={
          <Button
            onClick={() => {
              setBoot(null);
              setAttempt((n) => n + 1);
            }}
          >
            {t("retry")}
          </Button>
        }
      />
    );
  }
  if (boot.status === "unavailable") {
    return (
      <Message
        icon={<MonitorSmartphoneIcon className="size-5" />}
        title={t("unavailableTitle")}
        description={t("unavailableDescription")}
        action={
          <Button asChild>
            <Link href="/sell/setup">{t("chooseRegister")}</Link>
          </Button>
        }
      />
    );
  }
  if (boot.status === "inUse") {
    return (
      <Message
        icon={<MonitorSmartphoneIcon className="size-5" />}
        title={t("inUseTitle")}
        description={t("inUseDescription", { pending: String(boot.pendingCount) })}
        action={
          <div className="flex flex-col gap-2">
            {session.canForce ? (
              <Button
                onClick={() => {
                  setBoot(null);
                  setForce(true);
                  setAttempt((n) => n + 1);
                }}
              >
                {t("moveHere")}
              </Button>
            ) : (
              <p className="text-sm text-muted-foreground">{t("askManager")}</p>
            )}
            <Button variant="outline" asChild>
              <Link href="/sell/setup">{t("chooseRegister")}</Link>
            </Button>
          </div>
        }
      />
    );
  }
  if (!config || !loadedMembers) return <Centered busy text={t("starting")} />;
  if (!sessionMember && !session.isDevice) {
    return <Message icon={<MonitorSmartphoneIcon className="size-5" />} title={t("noAccessTitle")} description={t("noAccessDescription")} />;
  }

  const actor = actingMember ?? sessionMember;
  const sessionMemberId = sessionMember?.memberId ?? null;
  // Every sale is signed: the member selling unlocks the till with their PIN after every page load
  // (the signed-in user without a PIN sets one on the lock screen first).
  if (!actor || locked || !unlockedKey(actor.memberId)) {
    return (
      <LockScreen
        db={db}
        registerId={registerId}
        deviceId={deviceId}
        members={members}
        sessionMemberId={sessionMemberId}
        initialMemberId={locked || !actor ? null : actor.memberId}
        storeName={config.store.name}
        registerName={config.register.name}
        onPinSet={() => engine.kick(0)}
        onUnlock={(m) => {
          void db.session.put({ key: "acting", memberId: m.memberId, sessionUserId: session.userId, since: new Date().toISOString() });
          setLocked(false);
          setUnlocks((n) => n + 1);
        }}
      />
    );
  }

  const till: Till = {
    db,
    engine,
    config,
    deviceId,
    members,
    sessionMemberId,
    isDevice: session.isDevice ?? false,
    actor: { memberId: actor.memberId, userId: actor.userId, name: actor.name, role: actor.role },
    lock,
    printing,
    onShiftClosed,
  };
  const zDialog = (
    <>
      <ShiftReportDialog data={zReport} onClose={() => setZReport(null)} onPrint={(z) => void printer.print({ kind: "shift", data: z })} />
      {printElement}
    </>
  );

  if (!config.shift) {
    return (
      <TillContext.Provider value={till}>
      <PrintSettingsContext.Provider value={printSettings}>
        <OpenShiftCard
          registerName={config.register.name}
          storeName={config.store.name}
          defaultCash={lastClosed?.counted ?? null}
          onOpen={async (openingCash) => {
            await queueOpenShift(db, registerId, openingCash, actor, sessionMemberId);
            engine.kick();
            // The opening float goes into the drawer now.
            void printer.openDrawer();
          }}
        />
        {zDialog}
      </PrintSettingsContext.Provider>
      </TillContext.Provider>
    );
  }

  // One shift = one cashier's drawer: another cashier counts it first (a handover). Owners and
  // managers may ring up on it, approve or return without one.
  const drawerOwner = config.shift.cashierMemberId;
  if (actor.role === "cashier" && drawerOwner && drawerOwner !== actor.memberId) {
    const ownerName = members.find((m) => m.memberId === drawerOwner)?.name ?? config.shift.openedByName;
    return (
      <TillContext.Provider value={till}>
      <PrintSettingsContext.Provider value={printSettings}>
        <Message
          icon={<MonitorSmartphoneIcon className="size-5" />}
          title={t("handoverTitle", { name: ownerName ?? "—" })}
          description={t("handoverDescription", { name: ownerName ?? "—" })}
          action={
            <div className="flex flex-col gap-2">
              <Button onClick={() => setHandover(true)}>{t("handoverCount")}</Button>
              <Button variant="outline" onClick={lock}>
                {t("handoverSwitch", { name: ownerName ?? "—" })}
              </Button>
            </div>
          }
        />
        <CloseShiftDialog
          open={handover}
          cashierName={ownerName}
          onClose={() => setHandover(false)}
          onClosed={(row, totals) =>
            onShiftClosed({
              kind: "z", zNumber: row.zNumber, orgName: config.org.name, storeName: config.store.name, registerName: config.register.name,
              cashierName: ownerName, openedAt: row.openedAt, printedAt: row.closedAt, totals, counted: row.counted,
              approvedByName: row.approvedByName, pendingApproval: row.pendingApproval,
            })
          }
        />
        {zDialog}
      </PrintSettingsContext.Provider>
      </TillContext.Provider>
    );
  }

  const pos: PosContext = {
    orgId: config.org.id,
    orgName: config.org.name,
    role: actor.role,
    store: {
      id: config.store.id,
      name: config.store.name,
      code: config.store.code,
      phone: config.store.phone,
      address: config.store.address,
      receiptHeader: config.store.receiptHeader,
      receiptFooter: config.store.receiptFooter,
      scaleFormat: config.store.scaleFormat,
    },
    register: { id: config.register.id, name: config.register.name, code: config.register.code },
    shift: {
      id: config.shift.id,
      openedAt: config.shift.openedAt,
      openedByName: config.shift.openedByName,
      cashierMemberId: config.shift.cashierMemberId,
    },
    user: { id: actor.userId, memberId: actor.memberId, name: actor.name },
    maxDiscountBp: maxDiscountBp(config.permissions ?? [], actor.role),
    pricesIncludeTax: config.org.pricesIncludeTax,
    categories: categories.map((c) => ({ id: c.id, nameAr: c.nameAr, nameEn: c.nameEn })),
  };

  return (
    <TillContext.Provider value={till}>
      <PrintSettingsContext.Provider value={printSettings}>
      {/* Remount on seller or shift change: the open cart belongs to the member selling. */}
      <SellScreen key={`${actor.memberId}:${config.shift.id}`} pos={pos} />
      {zDialog}
    </PrintSettingsContext.Provider>
      </TillContext.Provider>
  );
}

function Centered({ text, busy }: { text: string; busy?: boolean }) {
  return (
    <div className="flex h-dvh items-center justify-center text-sm text-muted-foreground" aria-busy={busy}>
      {text}
    </div>
  );
}

function Message({ icon, title, description, action }: { icon: React.ReactNode; title: string; description: string; action?: React.ReactNode }) {
  return (
    <div className="flex h-dvh items-center justify-center p-4">
      <Card className="w-full max-w-md" role="alert">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {icon}
            {title}
          </CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        {action && <CardContent>{action}</CardContent>}
      </Card>
    </div>
  );
}
