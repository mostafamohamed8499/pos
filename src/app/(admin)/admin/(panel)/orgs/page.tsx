import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import type { Locale } from "@/i18n/config";
import { formatDateTime } from "@/lib/format";
import { formatEgp } from "@/lib/money";
import { requireSuperAdmin } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

type Row = { org_id: string; name: string; created_at: string; status: string | null; plan_code: string | null;
  interval: string | null; through: string | null; comp: boolean | null; mrr: number };
const STATUSES = ["trialing", "active", "past_due", "restricted", "canceled"] as const;

export default async function AdminOrgsPage({ searchParams }: PageProps<"/admin/orgs">) {
  await requireSuperAdmin();
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.slice(0, 100) : "";
  const status = typeof sp.status === "string" && (STATUSES as readonly string[]).includes(sp.status) ? sp.status : null;
  const page = pageFrom(sp.page);
  const t = await getTranslations("admin.orgs");
  const tStatus = await getTranslations("subscription");
  const tCommon = await getTranslations("common");
  const locale = (await getLocale()) as Locale;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("admin_orgs", { p_search: q || undefined, p_status: status ?? undefined, p_page: page });
  if (error) throw error;
  const res = data as unknown as { total: number; rows: Row[] };

  return (
    <div className="flex flex-col gap-3">
      <form className="flex flex-wrap gap-2" method="get">
        <Input name="q" defaultValue={q} placeholder={t("search")} aria-label={t("search")} className="h-9 w-64" />
        <select name="status" defaultValue={status ?? ""} aria-label={t("status")} className="h-9 rounded-md border bg-background px-2 text-sm">
          <option value="">{tCommon("all")}</option>
          {STATUSES.map((s) => <option key={s} value={s}>{tStatus(s)}</option>)}
        </select>
        <Button type="submit" variant="outline" size="sm" className="h-9">{tCommon("search")}</Button>
      </form>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("name")}</TableHead>
            <TableHead>{t("status")}</TableHead>
            <TableHead>{t("plan")}</TableHead>
            <TableHead>{t("through")}</TableHead>
            <TableHead>{t("mrr")}</TableHead>
            <TableHead>{t("created")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {res.rows.map((r) => (
            <TableRow key={r.org_id}>
              <TableCell><Link className="underline" href={`/admin/orgs/${r.org_id}`}>{r.name}</Link></TableCell>
              <TableCell>{r.status ? tStatus(r.status as "active") : "—"}{r.comp ? ` · ${t("comp")}` : ""}</TableCell>
              <TableCell>{r.plan_code ?? "—"}{r.interval ? ` · ${r.interval}` : ""}</TableCell>
              <TableCell>{r.through ? formatDateTime(r.through, locale, { dateStyle: "medium" }) : "—"}</TableCell>
              <TableCell>{formatEgp(r.mrr, locale)}</TableCell>
              <TableCell>{formatDateTime(r.created_at, locale, { dateStyle: "medium" })}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ListPagination page={page} pageSize={50} total={res.total} searchParams={sp} pathname="/admin/orgs" />
    </div>
  );
}
