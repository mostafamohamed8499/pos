import "server-only";
import nodemailer, { type Transporter } from "nodemailer";

// The app's own mail (invitations, owner notices), over SMTP. Local: Mailpit on 127.0.0.1:54325.
// Production: the same SMTP provider as Supabase Auth (SMTP_* env, server only).

export type Email = { to: string; subject: string; text: string; html: string };

let transport: Transporter | null = null;

function smtp() {
  transport ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST ?? "127.0.0.1",
    port: Number(process.env.SMTP_PORT ?? 54325),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? "" } : undefined,
  });
  return transport;
}

/** Sends one email; false (logged) if the SMTP server refused or couldn't be reached. */
export async function sendEmail(email: Email): Promise<boolean> {
  try {
    await smtp().sendMail({ from: process.env.SMTP_FROM ?? "POS <no-reply@pos.local>", ...email });
    return true;
  } catch (error) {
    console.error("email not sent", email.subject, error instanceof Error ? error.message : error);
    return false;
  }
}

/** For the HTML parts: names and org names are user input. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
