import { z } from "zod";
import { normalizePhone } from "@/lib/phone";

// Shared by the staff forms (browser) and the actions (server re-validates everything).

/** Same rule as private.assert_pin_strength: 6 digits, not one digit repeated, not a run. */
export function isStrongPin(pin: string): boolean {
  if (!/^\d{6}$/.test(pin)) return false;
  if (/^(\d)\1+$/.test(pin)) return false;
  return !"0123456789".includes(pin) && !"9876543210".includes(pin);
}

export const pinKeySchema = z.object({
  pin: z.string().refine(isStrongPin, "weakPin"),
  secret: z.string().min(40).max(64),
  wrapped: z.object({
    salt: z.string().max(64),
    iv: z.string().max(64),
    ct: z.string().max(200),
    iter: z.number().int().min(100_000),
  }),
});

const name = z.string().trim().min(2, "name").max(100, "name");
const phone = z
  .string()
  .trim()
  .transform((v, ctx) => {
    if (!v) return null;
    const p = normalizePhone(v);
    if (!p) ctx.addIssue({ code: "custom", message: "phone" });
    return p;
  });
const storeIds = z.array(z.uuid()).min(1, "stores").max(100);

export const addStaffSchema = z.object({
  name,
  phone,
  role: z.enum(["cashier", "manager"]),
  storeIds,
  key: pinKeySchema,
});

export const updateStaffSchema = z.object({
  memberId: z.uuid(),
  name: name.optional(),
  phone: phone.optional(),
  role: z.enum(["owner", "manager", "cashier"]),
  storeIds: z.array(z.uuid()).max(100),
  /** The acting owner's PIN, when demoting another owner. */
  pin: z.string().regex(/^\d{4,6}$/).optional(),
});

export const inviteSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254, "email").pipe(z.email("email")),
    role: z.enum(["manager", "owner"]),
    storeIds: z.array(z.uuid()).max(100),
    /** The acting owner's PIN, when inviting an owner. */
    pin: z.string().regex(/^\d{4,6}$/).optional(),
  })
  .refine((v) => v.role === "owner" || v.storeIds.length > 0, { message: "stores", path: ["storeIds"] });

export const pairingCodeSchema = z.union([
  z.object({ storeId: z.uuid(), registerId: z.uuid() }),
  z.object({
    storeId: z.uuid(),
    name: z.string().trim().min(1, "name").max(100, "name"),
    code: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9]{1,10}$/, "code")),
  }),
]);

export const transferSchema = z.object({
  memberId: z.uuid(),
  confirmName: z.string().trim().min(1).max(200),
  pin: z.string().regex(/^\d{4,6}$/),
});

/** Database hints the staff screens explain; anything else is a generic error. */
export const STAFF_ERRORS = [
  "plan_limit_staff",
  "plan_limit_registers",
  "not_allowed",
  "invalid_stores",
  "weak_pin",
  "code_taken",
  "too_many_codes",
  "already_member",
  "invitation_exists",
  "invalid_email",
  "too_soon",
  "invalid_target",
  "confirm_mismatch",
  "wrong_pin",
  "locked",
  "too_many_attempts",
  "no_pin",
  "pending",
  "primary_owner",
  "pin_required",
  "too_many_invitations",
] as const;
export type StaffError = (typeof STAFF_ERRORS)[number];

export function staffError(hint: string | null | undefined): StaffError | "unexpectedError" {
  return hint && (STAFF_ERRORS as readonly string[]).includes(hint) ? (hint as StaffError) : "unexpectedError";
}
