import { describe, expect, it } from "vitest";
import { isPublicPath } from "@/lib/supabase/proxy";

describe("isPublicPath", () => {
  it("lets both crons through (they check the bearer secret themselves)", () => {
    expect(isPublicPath("/api/billing/cron")).toBe(true);
    expect(isPublicPath("/api/email/cron")).toBe(true);
  });
  it("keeps everything else behind sign-in", () => {
    expect(isPublicPath("/api/email")).toBe(false);
    expect(isPublicPath("/api/email/other")).toBe(false);
    expect(isPublicPath("/api/emailx")).toBe(false);
    expect(isPublicPath("/sell")).toBe(false);
    expect(isPublicPath("/")).toBe(false);
  });
});
