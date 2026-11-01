import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { invitationEmail, ownerNoticeEmail } = await import("@/features/staff/emails");

describe("staff emails", () => {
  it("an invitation carries the emailed link and escapes the org name", () => {
    const mail = invitationEmail({
      to: "a@b.test",
      orgName: "<Shop & Co>",
      role: "manager",
      link: "http://localhost:3000/invite/tok?v=sec",
      expiresAt: "2026-11-09T10:00:00Z",
    });
    expect(mail.html).toContain('href="http://localhost:3000/invite/tok?v=sec"');
    expect(mail.html).toContain("&lt;Shop &amp; Co&gt;");
    expect(mail.html).not.toContain("<Shop");
    expect(mail.text).toContain("2026-11-09");
    expect(mail.subject).toContain("Invitation to join <Shop & Co>");
  });
  it("tells a demoted or removed owner who did it, in both languages", () => {
    const demoted = ownerNoticeEmail({ to: "o@b.test", orgName: "Shop", kind: "owner_demoted", actorName: "Ahmed", newRole: "manager", at: "2026-11-02T08:00:00Z" });
    expect(demoted.text).toContain("Ahmed changed your role in Shop from owner to manager on 2026-11-02.");
    expect(demoted.text).toContain("مدير");
    const removed = ownerNoticeEmail({ to: "o@b.test", orgName: "Shop", kind: "owner_deactivated", actorName: "<b>x</b>", newRole: null, at: "2026-11-02T08:00:00Z" });
    expect(removed.subject).toContain("Your access to Shop was removed");
    expect(removed.html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});
