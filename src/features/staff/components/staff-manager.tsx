"use client";

import { useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createMemberKey } from "@/features/pos/offline/keys";
import { formatDateTime } from "@/lib/format";
import { normalizeNumberInput } from "@/lib/numbers";
import {
  addStaff,
  inviteMember,
  resendInvitation,
  resetStaffPin,
  revokeInvitation,
  setStaffStatus,
  transferOwnership,
  updateStaff,
} from "../actions";
import { isStrongPin } from "../schemas";

export type StaffRow = {
  member_id: string;
  user_id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  role: "owner" | "manager" | "cashier";
  login: string;
  status: "active" | "disabled";
  store_ids: string[];
  has_pin: boolean;
  must_change: boolean;
  deactivated_at: string | null;
  /** The founding owner (or whoever they transferred to): changed only by an ownership transfer. */
  is_primary: boolean;
};
export type InvitationRow = { id: string; email: string; role: "owner" | "manager"; expires_at: string; store_ids: string[] };
type Store = { id: string; name: string };

const pinDigits = (v: string) => normalizeNumberInput(v).replace(/\D/g, "").slice(0, 6);

function useErrorText() {
  const t = useTranslations("staff");
  const tCommon = useTranslations("common");
  return (key: string) =>
    key === "forbidden" ? tCommon("forbidden") : t.has(`errors.${key}` as "errors.not_allowed") ? t(`errors.${key}` as "errors.not_allowed") : tCommon("unexpectedError");
}

export function StaffManager({
  members,
  invitations,
  stores,
  isOwner,
  selfUserId,
  orgName,
}: {
  members: StaffRow[];
  invitations: InvitationRow[];
  stores: Store[];
  isOwner: boolean;
  selfUserId: string;
  orgName: string;
}) {
  const t = useTranslations("staff");
  const tRoles = useTranslations("roles");
  const locale = useLocale() as Locale;
  const [dialog, setDialog] = useState<
    | { kind: "add" }
    | { kind: "edit"; row: StaffRow }
    | { kind: "pin"; row: StaffRow }
    | { kind: "status"; row: StaffRow }
    | { kind: "invite" }
    | { kind: "transfer" }
    | null
  >(null);
  const close = () => setDialog(null);
  const storeName = (id: string) => stores.find((s) => s.id === id)?.name;
  const transferTargets = members.filter((m) => m.role === "manager" && m.login === "email" && m.status === "active");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setDialog({ kind: "add" })}>{t("add")}</Button>
        {isOwner && (
          <Button variant="outline" onClick={() => setDialog({ kind: "invite" })}>
            {t("invite")}
          </Button>
        )}
        {isOwner && transferTargets.length > 0 && (
          <Button variant="ghost" onClick={() => setDialog({ kind: "transfer" })}>
            {t("transfer.open")}
          </Button>
        )}
      </div>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("name")}</TableHead>
              <TableHead>{t("role")}</TableHead>
              <TableHead>{t("branches")}</TableHead>
              <TableHead>{t("signIn")}</TableHead>
              <TableHead>{t("status")}</TableHead>
              <TableHead className="text-end">{t("actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((m) => {
              const self = m.user_id === selfUserId;
              return (
                <TableRow key={m.member_id} className={m.status === "disabled" ? "text-muted-foreground" : undefined}>
                  <TableCell>
                    <div className="font-medium">{m.name ?? "—"}</div>
                    {m.phone && (
                      <div className="text-xs" dir="ltr">
                        {m.phone}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {tRoles(m.role)}
                    {m.is_primary && (
                      <Badge variant="outline" className="ms-2">
                        {t("primaryOwner")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="max-w-56 truncate">
                    {m.role === "owner"
                      ? t("allBranches")
                      : m.store_ids.map((id) => storeName(id) ?? t("otherBranch")).join(t("listSeparator"))}
                  </TableCell>
                  <TableCell>
                    {m.email ? (
                      <span dir="ltr">{m.email}</span>
                    ) : (
                      <span>{t("pinOnly")}</span>
                    )}
                    {m.must_change && m.status === "active" && (
                      <Badge variant="outline" className="ms-2">
                        {t("mustChange")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {m.status === "active" ? (
                      <Badge variant="secondary">{t("active")}</Badge>
                    ) : (
                      <Badge variant="outline">
                        {t("deactivatedOn", { date: m.deactivated_at ? formatDateTime(m.deactivated_at, locale) : "" })}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-end">
                    {!self && !m.is_primary && (isOwner || (m.role === "cashier" && m.store_ids.every((id) => storeName(id) !== undefined))) && (
                      <div className="flex justify-end gap-1">
                        {m.status === "active" && (
                          <>
                            <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: "edit", row: m })}>
                              {t("edit")}
                            </Button>
                            {m.role !== "owner" && (
                              <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: "pin", row: m })}>
                                {t("resetPin")}
                              </Button>
                            )}
                          </>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setDialog({ kind: "status", row: m })}>
                          {m.status === "active" ? t("deactivate") : t("reactivate")}
                        </Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {isOwner && invitations.length > 0 && <Invitations invitations={invitations} storeName={storeName} />}

      {dialog?.kind === "add" && <StaffDialog stores={stores} isOwner={isOwner} onClose={close} />}
      {dialog?.kind === "edit" && <StaffDialog stores={stores} isOwner={isOwner} row={dialog.row} onClose={close} />}
      {dialog?.kind === "pin" && <ResetPinDialog row={dialog.row} onClose={close} />}
      {dialog?.kind === "status" && <StatusDialog row={dialog.row} onClose={close} />}
      {dialog?.kind === "invite" && <InviteDialog stores={stores} onClose={close} />}
      {dialog?.kind === "transfer" && <TransferDialog targets={transferTargets} orgName={orgName} onClose={close} />}
    </div>
  );
}

function PinFields({ pin, confirm, onPin, onConfirm }: { pin: string; confirm: string; onPin: (v: string) => void; onConfirm: (v: string) => void }) {
  const t = useTranslations("staff");
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="staff-pin">{t("initialPin")}</Label>
        <Input id="staff-pin" type="password" inputMode="numeric" autoComplete="new-password" dir="ltr"
          value={pin} onChange={(e) => onPin(pinDigits(e.target.value))} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="staff-pin2">{t("confirmPin")}</Label>
        <Input id="staff-pin2" type="password" inputMode="numeric" autoComplete="new-password" dir="ltr"
          value={confirm} onChange={(e) => onConfirm(pinDigits(e.target.value))} />
      </div>
      <p className="col-span-2 text-xs text-muted-foreground">{t("pinHint")}</p>
    </div>
  );
}

function StorePicker({ stores, value, onChange }: { stores: Store[]; value: string[]; onChange: (ids: string[]) => void }) {
  const t = useTranslations("staff");
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">{t("branches")}</legend>
      {stores.map((s) => (
        <label key={s.id} className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={value.includes(s.id)}
            onCheckedChange={(c) => onChange(c ? [...value, s.id] : value.filter((id) => id !== s.id))}
          />
          {s.name}
        </label>
      ))}
    </fieldset>
  );
}

/** The acting owner's own PIN, to confirm a change to another owner. */
function OwnerPinField({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint: string }) {
  const t = useTranslations("staff");
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="owner-pin">{t("yourPin")}</Label>
      <Input id="owner-pin" type="password" inputMode="numeric" autoComplete="off" dir="ltr" value={value}
        onChange={(e) => onChange(pinDigits(e.target.value))} />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function FormError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );
}

/** Add a PIN-only member, or edit one (role, branches, and name/phone of PIN-only staff). */
function StaffDialog({ stores, isOwner, row, onClose }: { stores: Store[]; isOwner: boolean; row?: StaffRow; onClose: () => void }) {
  const t = useTranslations("staff");
  const tRoles = useTranslations("roles");
  const errorText = useErrorText();
  const [name, setName] = useState(row?.name ?? "");
  const [phone, setPhone] = useState(row?.phone ?? "");
  const [role, setRole] = useState<StaffRow["role"]>(row?.role ?? "cashier");
  // Branches outside this user's view stay as they are.
  const [storeIds, setStoreIds] = useState<string[]>(row?.store_ids ?? (stores.length === 1 ? [stores[0].id] : []));
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [ownerPin, setOwnerPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const editsName = !row || row.login === "pin";
  // Demoting another owner: the acting owner confirms with their own PIN (checked by the server).
  const demotesOwner = row?.role === "owner" && role !== "owner";

  function submit() {
    setError(null);
    if (editsName && name.trim().length < 2) return setError("name");
    if (role !== "owner" && storeIds.length === 0) return setError("stores");
    if (demotesOwner && !/^\d{4,6}$/.test(ownerPin)) return setError("pin_required");
    if (!row) {
      if (!isStrongPin(pin)) return setError("weak_pin");
      if (pin !== confirm) return setError("mismatch");
    }
    startTransition(async () => {
      const res = row
        ? await updateStaff({
            memberId: row.member_id,
            name: editsName ? name : undefined,
            phone: editsName ? phone : undefined,
            role,
            storeIds: role === "owner" ? [] : storeIds,
            pin: demotesOwner ? ownerPin : undefined,
          })
        : await addStaff({ name, phone, role: role as "cashier" | "manager", storeIds, key: { pin, ...(await createMemberKey(pin)) } });
      setOwnerPin("");
      if (!res.ok) {
        const field = res.fieldErrors && Object.values(res.fieldErrors)[0];
        return setError(typeof field === "string" ? field : res.error);
      }
      toast.success(row ? t("saved") : t("added", { name }));
      onClose();
    });
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{row ? t("editTitle") : t("addTitle")}</DialogTitle>
          {!row && <DialogDescription>{t("addDescription")}</DialogDescription>}
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {editsName && (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-name">{t("name")}</Label>
                <Input id="staff-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-phone">{t("phone")}</Label>
                <Input id="staff-phone" type="tel" dir="ltr" value={phone} onChange={(e) => setPhone(e.target.value)} />
              </div>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label>{t("role")}</Label>
            <Select value={role} onValueChange={(v) => setRole(v as StaffRow["role"])} disabled={!isOwner}>
              <SelectTrigger aria-label={t("role")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {row?.role === "owner" && <SelectItem value="owner">{tRoles("owner")}</SelectItem>}
                <SelectItem value="cashier">{tRoles("cashier")}</SelectItem>
                {isOwner && <SelectItem value="manager">{tRoles("manager")}</SelectItem>}
              </SelectContent>
            </Select>
          </div>
          {role !== "owner" && <StorePicker stores={stores} value={storeIds} onChange={setStoreIds} />}
          {demotesOwner && <OwnerPinField value={ownerPin} onChange={setOwnerPin} hint={t("demoteOwnerHint")} />}
          {!row && <PinFields pin={pin} confirm={confirm} onPin={setPin} onConfirm={setConfirm} />}
          {error && <FormError>{errorText(error)}</FormError>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={pending}>
              {row ? t("save") : t("add")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ResetPinDialog({ row, onClose }: { row: StaffRow; onClose: () => void }) {
  const t = useTranslations("staff");
  const errorText = useErrorText();
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("resetPinTitle", { name: row.name ?? "" })}</DialogTitle>
          <DialogDescription>{t("resetPinDescription")}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!isStrongPin(pin)) return setError("weak_pin");
            if (pin !== confirm) return setError("mismatch");
            startTransition(async () => {
              const res = await resetStaffPin(row.member_id, { pin, ...(await createMemberKey(pin)) });
              if (!res.ok) return setError(res.error);
              toast.success(t("pinReset"));
              onClose();
            });
          }}
        >
          <PinFields pin={pin} confirm={confirm} onPin={setPin} onConfirm={setConfirm} />
          {error && <FormError>{errorText(error)}</FormError>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={pending}>
              {t("resetPin")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StatusDialog({ row, onClose }: { row: StaffRow; onClose: () => void }) {
  const t = useTranslations("staff");
  const errorText = useErrorText();
  const [pending, startTransition] = useTransition();
  const [ownerPin, setOwnerPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const deactivate = row.status === "active";
  // Any change to who holds owner rights (removing or giving back) needs the acting owner's PIN.
  const needsPin = row.role === "owner";
  return (
    <AlertDialog open onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{deactivate ? t("deactivateTitle", { name: row.name ?? "" }) : t("reactivateTitle", { name: row.name ?? "" })}</AlertDialogTitle>
          <AlertDialogDescription>{deactivate ? t("deactivateDescription") : t("reactivateDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        {needsPin && (
          <OwnerPinField value={ownerPin} onChange={setOwnerPin} hint={deactivate ? t("deactivateOwnerHint") : t("reactivateOwnerHint")} />
        )}
        {error && <FormError>{errorText(error)}</FormError>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending || (needsPin && ownerPin.length < 4)}
            onClick={(e) => {
              e.preventDefault();
              setError(null);
              startTransition(async () => {
                const res = await setStaffStatus(row.member_id, !deactivate, needsPin ? ownerPin : undefined);
                setOwnerPin("");
                if (!res.ok) return setError(res.error);
                toast.success(deactivate ? t("deactivated") : t("reactivated"));
                onClose();
              });
            }}
          >
            {deactivate ? t("deactivate") : t("reactivate")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function CopyLink({ link, emailSent }: { link: string; emailSent: boolean }) {
  const t = useTranslations("staff");
  return (
    <div className="flex flex-col gap-2 rounded-md bg-muted p-3 text-sm">
      <p>{emailSent ? t("inviteSent") : t("inviteNotSent")}</p>
      <div className="flex gap-2">
        <Input readOnly dir="ltr" value={link} onFocus={(e) => e.target.select()} aria-label={t("inviteLink")} />
        <Button
          type="button"
          variant="outline"
          onClick={() => navigator.clipboard.writeText(link).then(() => toast.success(t("copied")))}
        >
          {t("copy")}
        </Button>
      </div>
    </div>
  );
}

function InviteDialog({ stores, onClose }: { stores: Store[]; onClose: () => void }) {
  const t = useTranslations("staff");
  const tRoles = useTranslations("roles");
  const errorText = useErrorText();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"manager" | "owner">("manager");
  const [storeIds, setStoreIds] = useState<string[]>(stores.length === 1 ? [stores[0].id] : []);
  const [result, setResult] = useState<{ link: string; emailSent: boolean } | null>(null);
  const [ownerPin, setOwnerPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("inviteTitle")}</DialogTitle>
          <DialogDescription>{t("inviteDescription")}</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <CopyLink {...result} />
            <DialogFooter>
              <Button onClick={onClose}>{t("done")}</Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              if (role === "manager" && storeIds.length === 0) return setError("stores");
              startTransition(async () => {
                const res = await inviteMember({ email, role, storeIds, pin: role === "owner" ? ownerPin : undefined });
                setOwnerPin("");
                if (!res.ok) {
                  const field = res.fieldErrors && Object.values(res.fieldErrors)[0];
                  return setError(typeof field === "string" ? field : res.error);
                }
                setResult(res.data);
              });
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="invite-email">{t("email")}</Label>
              <Input id="invite-email" type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>{t("role")}</Label>
              <Select value={role} onValueChange={(v) => setRole(v as "manager" | "owner")}>
                <SelectTrigger aria-label={t("role")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="manager">{tRoles("manager")}</SelectItem>
                  <SelectItem value="owner">{tRoles("owner")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {role === "manager" && <StorePicker stores={stores} value={storeIds} onChange={setStoreIds} />}
            {role === "owner" && <OwnerPinField value={ownerPin} onChange={setOwnerPin} hint={t("inviteOwnerHint")} />}
            {error && <FormError>{errorText(error)}</FormError>}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button type="submit" disabled={pending || !email}>
                {t("sendInvite")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Invitations({ invitations, storeName }: { invitations: InvitationRow[]; storeName: (id: string) => string | undefined }) {
  const t = useTranslations("staff");
  const tRoles = useTranslations("roles");
  const errorText = useErrorText();
  const locale = useLocale() as Locale;
  const [links, setLinks] = useState<Record<string, { link: string; emailSent: boolean }>>({});
  const [pending, startTransition] = useTransition();
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-lg font-semibold">{t("invitations")}</h2>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("email")}</TableHead>
              <TableHead>{t("role")}</TableHead>
              <TableHead>{t("branches")}</TableHead>
              <TableHead>{t("expires")}</TableHead>
              <TableHead className="text-end">{t("actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invitations.map((i) => {
              const expired = new Date(i.expires_at) <= new Date();
              return (
                <TableRow key={i.id}>
                  <TableCell dir="ltr" className="text-start">
                    {i.email}
                    {links[i.id] && <CopyLink {...links[i.id]} />}
                  </TableCell>
                  <TableCell>{tRoles(i.role)}</TableCell>
                  <TableCell>{i.role === "owner" ? t("allBranches") : i.store_ids.map((id) => storeName(id) ?? "").join(t("listSeparator"))}</TableCell>
                  <TableCell>{expired ? <Badge variant="outline">{t("expired")}</Badge> : formatDateTime(i.expires_at, locale)}</TableCell>
                  <TableCell className="text-end">
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="ghost" disabled={pending}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await resendInvitation(i.id);
                            if (!res.ok) return void toast.error(errorText(res.error));
                            setLinks((l) => ({ ...l, [i.id]: res.data }));
                          })
                        }
                      >
                        {t("resend")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={pending}
                        onClick={() =>
                          startTransition(async () => {
                            const res = await revokeInvitation(i.id);
                            if (!res.ok) return void toast.error(errorText(res.error));
                            toast.success(t("revoked"));
                          })
                        }
                      >
                        {t("revoke")}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

/** Owner → an active manager with an email login. Typed org name + the owner's PIN (checked by the server). */
function TransferDialog({ targets, orgName, onClose }: { targets: StaffRow[]; orgName: string; onClose: () => void }) {
  const t = useTranslations("staff.transfer");
  const router = useRouter();
  const tStaff = useTranslations("staff");
  const errorText = useErrorText();
  const [memberId, setMemberId] = useState(targets[0]?.member_id ?? "");
  const [confirmName, setConfirmName] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            startTransition(async () => {
              const res = await transferOwnership({ memberId, confirmName, pin });
              setPin("");
              if (!res.ok) return setError(res.error);
              toast.success(t("done"));
              router.replace("/");
          router.refresh();
            });
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label>{t("newOwner")}</Label>
            <Select value={memberId} onValueChange={setMemberId}>
              <SelectTrigger aria-label={t("newOwner")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {targets.map((m) => (
                  <SelectItem key={m.member_id} value={m.member_id}>
                    {m.name ?? m.email}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="transfer-name">{t("typeName", { name: orgName })}</Label>
            <Input id="transfer-name" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="transfer-pin">{t("yourPin")}</Label>
            <Input id="transfer-pin" type="password" inputMode="numeric" autoComplete="off" dir="ltr" value={pin}
              onChange={(e) => setPin(pinDigits(e.target.value))} />
          </div>
          {error && <FormError>{errorText(error)}</FormError>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {tStaff("cancel")}
            </Button>
            <Button type="submit" variant="destructive" disabled={pending || !memberId || confirmName.trim() !== orgName || pin.length < 4}>
              {t("confirm")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
