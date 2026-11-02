import "server-only";
import { escapeHtml, type Email } from "@/lib/email";

// Bilingual (Arabic first, then English) emails of the staff flows. Digits stay Western; dates are
// ISO days so no locale formatting is needed in a mail client.

const ROLE = {
  owner: { ar: "مالك", en: "owner" },
  manager: { ar: "مدير", en: "manager" },
  cashier: { ar: "كاشير", en: "cashier" },
} as const;
type Role = keyof typeof ROLE;

export function layout(arLines: string[], enLines: string[], link?: { href: string; ar: string; en: string }): string {
  const p = (lines: string[]) => lines.map((l) => `<p>${l}</p>`).join("");
  const button = link
    ? `<p><a href="${escapeHtml(link.href)}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;border-radius:6px;text-decoration:none">${link.ar} / ${link.en}</a></p>`
    : "";
  return `<div style="font-family:system-ui,sans-serif;line-height:1.6"><div dir="rtl">${p(arLines)}</div><div dir="ltr">${p(enLines)}</div>${button}</div>`;
}

export function invitationEmail(p: { to: string; orgName: string; role: Role; link: string; expiresAt: string }): Email {
  const org = escapeHtml(p.orgName);
  const day = p.expiresAt.slice(0, 10);
  const role = ROLE[p.role] ?? ROLE.manager;
  return {
    to: p.to,
    subject: `دعوة للانضمام إلى ${p.orgName} / Invitation to join ${p.orgName}`,
    text: [
      `لديك دعوة للانضمام إلى ${p.orgName} بدور ${role.ar}. افتح الرابط لقبولها (صالح حتى ${day}):`,
      `You are invited to join ${p.orgName} as ${role.en}. Open the link to accept (valid until ${day}):`,
      p.link,
    ].join("\n\n"),
    html: layout(
      [`لديك دعوة للانضمام إلى <b>${org}</b> بدور ${role.ar}.`, `الرابط صالح حتى ${day}. لا تشاركه مع أحد.`],
      [`You are invited to join <b>${org}</b> as ${role.en}.`, `The link works until ${day}. Don't share it.`],
      { href: p.link, ar: "قبول الدعوة", en: "Accept the invitation" },
    ),
  };
}

export function ownerNoticeEmail(p: {
  to: string;
  orgName: string;
  kind: "owner_demoted" | "owner_deactivated" | "owner_added";
  actorName: string | null;
  ownerName?: string | null;
  newRole: Role | null;
  at: string;
}): Email {
  const actor = p.actorName ?? "—";
  const day = p.at.slice(0, 10);
  const role = ROLE[p.newRole ?? "manager"];
  // Plain values for the text part; escaped ones for the HTML.
  const lines = (org: string, who: string, owner: string) =>
    p.kind === "owner_added"
      ? { ar: `أعاد ${who} صلاحيات المالك إلى ${owner} في ${org} بتاريخ ${day}.`, en: `${who} gave owner rights back to ${owner} in ${org} on ${day}.` }
      : p.kind === "owner_demoted"
        ? { ar: `غيّر ${who} دورك في ${org} من مالك إلى ${role.ar} بتاريخ ${day}.`, en: `${who} changed your role in ${org} from owner to ${role.en} on ${day}.` }
        : { ar: `أوقف ${who} وصولك إلى ${org} بتاريخ ${day}.`, en: `${who} removed your access to ${org} on ${day}.` };
  const text = lines(p.orgName, actor, p.ownerName ?? "—");
  const html = lines(`<b>${escapeHtml(p.orgName)}</b>`, escapeHtml(actor), escapeHtml(p.ownerName ?? "—"));
  const help =
    p.kind === "owner_added"
      ? { ar: "إذا لم تكن تتوقع ذلك، راجع صفحة الموظفين فورًا.", en: "If you didn't expect this, check the Staff page now." }
      : { ar: "إذا لم تكن تتوقع ذلك، تواصل مع المالك الأساسي فورًا.", en: "If you didn't expect this, contact the primary owner now." };
  const subject =
    p.kind === "owner_added"
      ? `مالك جديد في ${p.orgName} / Owner rights granted in ${p.orgName}`
      : p.kind === "owner_demoted"
        ? `تغيّر دورك في ${p.orgName} / Your role in ${p.orgName} changed`
        : `أُوقف وصولك إلى ${p.orgName} / Your access to ${p.orgName} was removed`;
  return {
    to: p.to,
    subject,
    text: [text.ar, help.ar, text.en, help.en].join("\n\n"),
    html: layout([html.ar, help.ar], [html.en, help.en]),
  };
}
