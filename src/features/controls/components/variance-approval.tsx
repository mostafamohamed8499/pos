"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { normalizeNumberInput } from "@/lib/numbers";
import { approveVariance } from "../actions";

/** Approve a drawer count left pending: an owner/manager of the branch enters their PIN (checked by the server). */
export function VarianceApproval({ shiftId, approvers }: { shiftId: string; approvers: Array<{ id: string; name: string }> }) {
  const t = useTranslations("shifts");
  const tApproval = useTranslations("pos.approval");
  const [approver, setApprover] = useState(approvers[0]?.id ?? "");
  const [pin, setPin] = useState("");
  const [pending, startTransition] = useTransition();

  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const res = await approveVariance({ shiftId, approverMemberId: approver, pin });
          setPin("");
          if (!res.ok) return void toast.error(t("approveFailed"));
          if (res.data.reason) return void toast.error(tApproval(`errors.${res.data.reason}` as "errors.wrong_pin"));
          toast.success(t("approved"));
        });
      }}
    >
      <Select value={approver} onValueChange={setApprover}>
        <SelectTrigger className="h-10 w-48" aria-label={tApproval("approver")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {approvers.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              {a.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Input type="password" inputMode="numeric" autoComplete="off" dir="ltr" className="h-10 w-32" aria-label={tApproval("pin")}
        placeholder={tApproval("pin")} value={pin} onChange={(e) => setPin(normalizeNumberInput(e.target.value).replace(/\D/g, "").slice(0, 6))} />
      <Button type="submit" disabled={!approver || pin.length < 4 || pending}>
        {t("approve")}
      </Button>
    </form>
  );
}
