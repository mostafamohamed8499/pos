"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { parseEgp } from "@/lib/money";
import { normalizeNumberInput } from "@/lib/numbers";
import { PERMISSION_KEYS, type PermissionKey, type PermissionLevel, type RolePermissions } from "@/lib/permissions";
import { savePermissions } from "../actions";

type EditableRole = "manager" | "cashier";
const ROLES: EditableRole[] = ["manager", "cashier"];
const LEVELS: PermissionLevel[] = ["allow", "approve", "deny"];
const LIMITS: Partial<Record<PermissionKey, "refund_limit" | "cash_movement_limit">> = {
  refund: "refund_limit",
  cash_movement: "cash_movement_limit",
};

type RoleState = Record<PermissionKey, PermissionLevel> & { discount: string; refund_limit: string; cash_movement_limit: string };

const egp = (piasters: number | null) => (piasters === null ? "" : (piasters / 100).toFixed(2));

/** Owner screen: what each role may do (allow / needs a manager PIN / never). The owner has every right. */
export function PermissionsForm({
  matrix,
  settings,
}: {
  matrix: RolePermissions[];
  settings: { shift_variance_threshold: number; return_window_days: number };
}) {
  const t = useTranslations("permissions");
  const tRoles = useTranslations("roles");
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<Record<EditableRole, RoleState>>(() => {
    const init = (role: EditableRole): RoleState => {
      const r = matrix.find((m) => m.role === role)!;
      return {
        ...(Object.fromEntries(PERMISSION_KEYS.map((k) => [k, r[k]])) as Record<PermissionKey, PermissionLevel>),
        discount: String(r.max_discount_bp / 100),
        refund_limit: egp(r.refund_limit),
        cash_movement_limit: egp(r.cash_movement_limit),
      };
    };
    return { manager: init("manager"), cashier: init("cashier") };
  });
  const [threshold, setThreshold] = useState(egp(settings.shift_variance_threshold));
  const [windowDays, setWindowDays] = useState(String(settings.return_window_days));
  const [error, setError] = useState<string | null>(null);

  const set = (role: EditableRole, patch: Partial<RoleState>) => setState((s) => ({ ...s, [role]: { ...s[role], ...patch } }));

  function save() {
    const toLimit = (v: string) => (v.trim() === "" ? null : parseEgp(v));
    const roles = {} as Record<EditableRole, Record<string, unknown>>;
    for (const role of ROLES) {
      const r = state[role];
      const pct = Number(normalizeNumberInput(r.discount));
      const refundLimit = toLimit(r.refund_limit);
      const cashLimit = toLimit(r.cash_movement_limit);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100 || (r.refund_limit.trim() && refundLimit === null) || (r.cash_movement_limit.trim() && cashLimit === null)) {
        return setError("invalid");
      }
      roles[role] = {
        ...Object.fromEntries(PERMISSION_KEYS.map((k) => [k, r[k]])),
        max_discount_bp: Math.round(pct * 100),
        refund_limit: refundLimit,
        cash_movement_limit: cashLimit,
      };
    }
    const varianceThreshold = parseEgp(threshold || "0");
    const days = Number(normalizeNumberInput(windowDays));
    if (varianceThreshold === null || !Number.isInteger(days) || days < 0 || days > 3650) return setError("invalid");
    setError(null);
    startTransition(async () => {
      const res = await savePermissions({
        roles: roles as never,
        settings: { shift_variance_threshold: varianceThreshold, return_window_days: days },
      });
      if (res.ok) toast.success(t("saved"));
      else toast.error(t("saveFailed"));
    });
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <Card>
        <CardHeader>
          <CardTitle>{t("matrixTitle")}</CardTitle>
          <CardDescription>{t("matrixDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full min-w-[34rem] text-sm">
            <thead>
              <tr className="text-start">
                <th className="py-2 text-start font-medium">{t("action")}</th>
                <th className="py-2 text-start font-medium">{tRoles("owner")}</th>
                {ROLES.map((role) => (
                  <th key={role} className="py-2 text-start font-medium">
                    {tRoles(role)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              <tr>
                <td className="py-2">{t("keys.max_discount")}</td>
                <td className="py-2 text-muted-foreground">100%</td>
                {ROLES.map((role) => (
                  <td key={role} className="py-2">
                    <Input inputMode="decimal" dir="ltr" className="h-9 w-24" aria-label={`${t("keys.max_discount")} · ${tRoles(role)}`}
                      value={state[role].discount} onChange={(e) => set(role, { discount: e.target.value })} />
                  </td>
                ))}
              </tr>
              {PERMISSION_KEYS.map((key) => (
                <tr key={key}>
                  <td className="py-2">{t(`keys.${key}`)}</td>
                  <td className="py-2 text-muted-foreground">{t("levels.allow")}</td>
                  {ROLES.map((role) => {
                    const limitKey = LIMITS[key];
                    return (
                      <td key={role} className="py-2">
                        <div className="flex flex-col gap-1">
                          <Select value={state[role][key]} onValueChange={(v) => set(role, { [key]: v as PermissionLevel })}>
                            <SelectTrigger className="h-9 w-40" aria-label={`${t(`keys.${key}`)} · ${tRoles(role)}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {LEVELS.map((l) => (
                                <SelectItem key={l} value={l}>
                                  {t(`levels.${l}`)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {limitKey && state[role][key] === "allow" && (
                            <Input inputMode="decimal" dir="ltr" className="h-8 w-40" placeholder={t("noLimit")}
                              aria-label={`${t("limit")} · ${t(`keys.${key}`)} · ${tRoles(role)}`}
                              value={state[role][limitKey]} onChange={(e) => set(role, { [limitKey]: e.target.value })} />
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-xs text-muted-foreground">{t("limitHint")}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("settingsTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="variance-threshold">{t("varianceThreshold")}</Label>
            <Input id="variance-threshold" inputMode="decimal" dir="ltr" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            <p className="text-xs text-muted-foreground">{t("varianceThresholdHint")}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="return-window">{t("returnWindow")}</Label>
            <Input id="return-window" inputMode="numeric" dir="ltr" value={windowDays} onChange={(e) => setWindowDays(e.target.value)} />
            <p className="text-xs text-muted-foreground">{t("returnWindowHint")}</p>
          </div>
        </CardContent>
      </Card>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t("invalid")}
        </p>
      )}
      <Button type="submit" className="self-start" disabled={pending}>
        {t("save")}
      </Button>
    </form>
  );
}
