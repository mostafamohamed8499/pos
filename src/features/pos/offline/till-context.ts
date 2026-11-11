"use client";

import { createContext, useContext } from "react";
import type { MemberRow, PosDb, RegisterConfig } from "./db";
import type { Actor } from "./outbox";
import type { SyncEngine } from "./sync-engine";
import type { ShiftReportData } from "../receipt/doc";
import type { Printing } from "../receipt/printer";

/** The running till: its database and sync engine, who is signed in and who is selling. */
export type Till = {
  db: PosDb;
  engine: SyncEngine;
  config: RegisterConfig;
  deviceId: string;
  members: MemberRow[];
  /** The member of the signed-in session (their own sales need no PIN). */
  sessionMemberId: string | null;
  actor: Actor & { role: MemberRow["role"] };
  /** Locks the till: the next member unlocks it with their PIN. */
  lock: () => void;
  /** A paired till's own session: no sign-out (its password exists nowhere), unpairing is done from the back office. */
  isDevice?: boolean;
  /** Receipts, reports and the cash drawer: USB thermal printer, or the browser dialog. */
  printing: Printing;
  /** A drawer was closed here: the till shows (and prints) its Z-report, then asks for the next drawer. */
  onShiftClosed: (z: ShiftReportData) => void;
};

export const TillContext = createContext<Till | null>(null);

export function useTill(): Till {
  const till = useContext(TillContext);
  if (!till) throw new Error("useTill outside the till");
  return till;
}
