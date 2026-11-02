import "server-only";
import { getTranslations } from "next-intl/server";
import type { Completeness } from "./queries";

/** The "numbers may be incomplete" lines: tills holding unsynced rows, silent tills, refused sales. */
export async function completenessWarnings(c: Completeness, fmt: { number: (n: number) => string; dateTime: (iso: string) => string; list: (items: string[]) => string }) {
  const t = await getTranslations("reports.incomplete");
  const out: string[] = [];
  if (c.pending.length > 0) {
    out.push(t("pending", {
      registers: fmt.list(c.pending.map((p) => t("pendingRegister", {
        register: `${p.store_name} · ${p.register_name}`, count: fmt.number(p.pending_count),
        since: p.oldest_pending_at ? fmt.dateTime(p.oldest_pending_at) : "—",
      }))),
    }));
  }
  if (c.silent.length > 0) {
    out.push(t("silent", {
      registers: fmt.list(c.silent.map((s) => t("silentRegister", { register: `${s.store_name} · ${s.register_name}`, since: fmt.dateTime(s.last_seen_at) }))),
    }));
  }
  if (c.failures > 0) out.push(t("failures", { count: fmt.number(c.failures) }));
  return out;
}
