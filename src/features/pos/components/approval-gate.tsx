"use client";

import { useCallback, useRef, useState } from "react";
import { canApprove, permissionFor, type PermissionKey, type Role } from "@/lib/permissions";
import { verifyPin } from "../offline/identity";
import { proofMessage, sign } from "../offline/keys";
import type { KindApproval } from "../offline/outbox";
import { useTill } from "../offline/till-context";
import { transport } from "../offline/transport";
import { ApprovalDialog } from "./approval-dialog";

// One place for "this needs a manager": the matrix says allow / approve / deny for the member
// selling; an approval is one PIN entry that may cover several keys (a late return is a refund
// and a no-receipt return). Signed on the till when the approver is enrolled here and the amount
// is within the org's offline cap, otherwise checked by the server (online).

export type GateKey = PermissionKey | "variance";

export type GateRequest = {
  keys: GateKey[];
  /** What the approval is bound to (client_uuid of the return, movement, event, cart or close). */
  subject: string;
  amount: number;
  description: string;
  /** What else the approval names (a refund's "cash" / "original" destination); the server checks it. */
  binding?: string | null;
};

export type Approvals = Partial<Record<GateKey, KindApproval>>;

type Pending = GateRequest & { resolve: (a: Approvals | null) => void };

export function useApprovalGate() {
  const { db, config, members } = useTill();
  const [pending, setPending] = useState<Pending | null>(null);
  const result = useRef<Approvals | null>(null);

  const approvers = members.filter(
    (m) =>
      (m.role === "owner" || m.role === "manager") &&
      (pending?.keys ?? []).every((k) => k === "variance" || canApprove(config.permissions, m.role, k, pending?.amount ?? 0)),
  );

  /** Resolves with the approvals, or null when cancelled. */
  const request = useCallback((req: GateRequest) => new Promise<Approvals | null>((resolve) => setPending({ ...req, resolve })), []);

  async function submit(approverMemberId: string, pin: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!pending) return { ok: false, reason: "unexpected" };
    const approver = approvers.find((m) => m.memberId === approverMemberId);
    if (!approver) return { ok: false, reason: "not_approver" };
    const offline = !!approver.wrapped && pending.amount <= config.org.maxOfflineApprovalAmount;
    const out: Approvals = {};
    if (offline) {
      const res = await verifyPin(db, approver, pin);
      if (!res.ok) return { ok: false, reason: res.reason };
      for (const k of pending.keys) {
        out[k] = {
          approverMemberId,
          approverName: approver.name,
          amount: pending.amount,
          keyId: res.keyId,
          proof: await sign(res.key, proofMessage.approveKind(k, pending.subject, pending.amount, pending.binding)),
        };
      }
    } else {
      for (const k of pending.keys) {
        const res = await transport.requestKindApproval({
          storeId: config.store.id,
          kind: k,
          subject: pending.subject,
          approverMemberId,
          pin,
          amount: pending.amount,
          binding: pending.binding ?? null,
        });
        if (!res.ok) return { ok: false, reason: res.kind === "network" ? (approver.wrapped ? "offline_cap" : "not_enrolled") : (res.hint ?? "unexpected") };
        if (!res.data.ok || !res.data.approval_id) return { ok: false, reason: res.data.reason ?? "wrong_pin" };
        out[k] = { approverMemberId, approverName: approver.name, amount: pending.amount, approvalId: res.data.approval_id };
      }
    }
    result.current = out;
    return { ok: true };
  }

  const finish = (value: Approvals | null) => {
    pending?.resolve(value);
    result.current = null;
    setPending(null);
  };

  const element = (
    <ApprovalDialog
      open={!!pending}
      approvers={approvers}
      description={pending?.description ?? ""}
      onSubmit={submit}
      onClose={() => finish(null)}
      onApproved={() => finish(result.current)}
    />
  );

  return { request, element };
}

/** What the matrix says for the member selling now. */
export function useCan() {
  const { config, actor } = useTill();
  return useCallback(
    (key: PermissionKey, amount = 0) => permissionFor(config.permissions, actor.role as Role, key, amount),
    [config.permissions, actor.role],
  );
}
