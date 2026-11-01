import { describe, expect, it } from "vitest";
import { addStaffSchema, inviteSchema, isStrongPin, pairingCodeSchema, staffError } from "@/features/staff/schemas";
import { formatPairingCode, normalizePairingCode } from "@/lib/pairing-code";

const KEY = { pin: "204913", secret: "A".repeat(44), wrapped: { salt: "s", iv: "i", ct: "c", iter: 600_000 } };
const STORE = "d3000000-0000-4000-8000-000000000001";

describe("pairing codes (same rules as redeem_pairing_code)", () => {
  it("accepts any case, spaces and dashes", () => {
    expect(normalizePairingCode("vv1r-9dd2")).toBe("VV1R9DD2");
    expect(normalizePairingCode(" VV1R 9DD2 ")).toBe("VV1R9DD2");
  });
  it("reads O as 0 and I/L as 1", () => {
    expect(normalizePairingCode("OIL0-ABCD")).toBe("0110ABCD");
  });
  it("refuses U, wrong lengths and empty input", () => {
    expect(normalizePairingCode("UUUU-UUUU")).toBeNull();
    expect(normalizePairingCode("ABC")).toBeNull();
    expect(normalizePairingCode("ABCD-EFGH-J")).toBeNull();
    expect(normalizePairingCode("")).toBeNull();
  });
  it("shows the code as XXXX-XXXX", () => {
    expect(formatPairingCode("VV1R9DD2")).toBe("VV1R-9DD2");
  });
});

describe("PIN strength (same rule as private.assert_pin_strength)", () => {
  it.each(["204913", "730194", "135792"])("accepts %s", (pin) => expect(isStrongPin(pin)).toBe(true));
  it.each(["123456", "654321", "111111", "12345", "1234567", "12a456", "٢٠٤٩١٣"])("refuses %s", (pin) =>
    expect(isStrongPin(pin)).toBe(false),
  );
});

describe("staff schemas", () => {
  it("normalises an Egyptian mobile and allows no phone", () => {
    const withPhone = addStaffSchema.parse({ name: " Sara ", phone: "+20 101 234 5678", role: "cashier", storeIds: [STORE], key: KEY });
    expect(withPhone.name).toBe("Sara");
    expect(withPhone.phone).toBe("01012345678");
    expect(addStaffSchema.parse({ name: "Sara", phone: "", role: "cashier", storeIds: [STORE], key: KEY }).phone).toBeNull();
  });
  it("never adds an owner directly, and needs a branch and a strong PIN", () => {
    expect(addStaffSchema.safeParse({ name: "Sara", phone: "", role: "owner", storeIds: [STORE], key: KEY }).success).toBe(false);
    expect(addStaffSchema.safeParse({ name: "Sara", phone: "", role: "cashier", storeIds: [], key: KEY }).success).toBe(false);
    expect(
      addStaffSchema.safeParse({ name: "Sara", phone: "", role: "cashier", storeIds: [STORE], key: { ...KEY, pin: "123456" } }).success,
    ).toBe(false);
  });
  it("invites managers to branches and owners to everything, lower-casing the email", () => {
    expect(inviteSchema.parse({ email: " New@Test.Local ", role: "owner", storeIds: [] }).email).toBe("new@test.local");
    expect(inviteSchema.safeParse({ email: "m@test.local", role: "manager", storeIds: [] }).success).toBe(false);
    expect(inviteSchema.safeParse({ email: "c@test.local", role: "cashier", storeIds: [STORE] }).success).toBe(false);
  });
  it("pairs an existing register or names a new one", () => {
    expect(pairingCodeSchema.safeParse({ storeId: STORE, registerId: STORE }).success).toBe(true);
    expect(pairingCodeSchema.parse({ storeId: STORE, name: "Till 2", code: "r2" })).toMatchObject({ code: "R2" });
    expect(pairingCodeSchema.safeParse({ storeId: STORE, name: "Till 2", code: "R-2" }).success).toBe(false);
  });
  it("maps known database hints, anything else is generic", () => {
    expect(staffError("plan_limit_staff")).toBe("plan_limit_staff");
    expect(staffError("plan_limit_registers")).toBe("plan_limit_registers");
    expect(staffError("something_else")).toBe("unexpectedError");
    expect(staffError(null)).toBe("unexpectedError");
  });
});
