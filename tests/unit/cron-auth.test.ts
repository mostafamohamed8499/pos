import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { cronAuthorized } = await import("@/lib/cron-auth");

const secret = "s".repeat(32);

describe("cronAuthorized", () => {
  it("accepts the exact bearer secret", () => {
    expect(cronAuthorized(`Bearer ${secret}`, secret)).toBe(true);
  });
  it("refuses a missing, wrong or differently sized header", () => {
    expect(cronAuthorized(null, secret)).toBe(false);
    expect(cronAuthorized(`Bearer ${"t".repeat(32)}`, secret)).toBe(false);
    expect(cronAuthorized(`Bearer ${secret}x`, secret)).toBe(false);
    expect(cronAuthorized(secret, secret)).toBe(false);
  });
  it("is closed when the secret is unset or too short", () => {
    expect(cronAuthorized("Bearer ", "")).toBe(false);
    expect(cronAuthorized("Bearer short", "short")).toBe(false);
  });
});
