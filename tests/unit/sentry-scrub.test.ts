import { describe, expect, it } from "vitest";
import { REDACTED, scrubBreadcrumb, scrubEvent, scrubString } from "@/lib/sentry-scrub";

describe("scrubString", () => {
  it("removes emails, Egyptian phones and PIN-like digits", () => {
    expect(scrubString("owner@demo.test failed")).toBe(`${REDACTED} failed`);
    expect(scrubString("call +20 100 123 4567 or 01001234567")).not.toMatch(/\d{4}/);
    expect(scrubString("pin 258046 wrong")).toBe(`pin ${REDACTED} wrong`);
  });
  it("keeps uuids and short numbers", () => {
    const id = "d1000000-0000-4000-8000-000000000001";
    expect(scrubString(`org ${id} total 42`)).toBe(`org ${id} total 42`);
  });
  it("redacts tokens in URLs", () => {
    expect(scrubString("https://x.app/invite/abcDEF123?v=secret")).toBe(`https://x.app/invite/${REDACTED}?v=${REDACTED}`);
    expect(scrubString("/pair?code=ABCD2345")).toBe(`/pair?code=${REDACTED}`);
    expect(scrubString("/auth/confirm?token_hash=xyz&type=email")).toBe(`/auth/confirm?token_hash=${REDACTED}&type=${REDACTED}`);
  });
});

describe("scrubEvent", () => {
  it("drops headers, cookies, bodies and user details", () => {
    const out = scrubEvent({
      message: "sale by cashier@demo.test",
      request: { url: "https://x.app/sell?q=1", headers: { authorization: "Bearer abc" }, cookies: { sb: "x" }, data: { pin: "147036" } },
      user: { id: "u1", email: "a@b.co", ip_address: "1.2.3.4" },
      extra: { nested: { phone: "01001234567", note: "PIN 147036" } },
    });
    expect(out.message).toBe(`sale by ${REDACTED}`);
    expect(out.request?.url).toBe(`https://x.app/sell?q=${REDACTED}`);
    expect(out.request?.headers).toBeUndefined();
    expect(out.request?.cookies).toBeUndefined();
    expect(out.request?.data).toBeUndefined();
    expect(out.user).toEqual({ id: "u1" });
    expect(JSON.stringify(out.extra)).not.toMatch(/0100|147036/);
  });
});

describe("scrubBreadcrumb", () => {
  it("scrubs fetch URLs in breadcrumb data", () => {
    const c = scrubBreadcrumb({ category: "fetch", data: { url: "https://db.example/rest/v1/x?email=eq.a@b.co" } });
    expect(c.data?.url).toBe(`https://db.example/rest/v1/x?email=${REDACTED}`);
  });
});

describe("tokens in free text", () => {
  it("redacts JWTs and API keys inside messages", async () => {
    const { scrubString, REDACTED } = await import("@/lib/sentry-scrub");
    const out = scrubString("fetch failed with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.abc_DEF-123 and sb_secret_abcdefghijklmnop then re_abcdefghijkl123");
    expect(out).not.toMatch(/eyJ|sb_secret_a|re_abc/);
    expect(out).toContain(REDACTED);
  });
});
