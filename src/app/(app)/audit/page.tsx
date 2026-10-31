import { getLocale, getTranslations } from "next-intl/server";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FilterSelect } from "@/components/data/filter-select";
import { ListPagination, pageFrom } from "@/components/data/list-pagination";
import { DateRange } from "@/features/controls/components/date-range";
import { dateRange } from "@/features/controls/queries";
import type { Locale } from "@/i18n/config";
import { requireEditor } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { createClient } from "@/lib/supabase/server";

type AuditRow = { id: string; at: string; actor_id: string | null; actor_name: string | null; action: string; entity: string;
  entity_id: string | null; old_data: Record<string, unknown> | null; new_data: Record<string, unknown> | null };

/** What changed between old and new (keys whose values differ), or the whole row for an insert/delete. */
function changes(row: AuditRow): Array<[string, unknown, unknown]> {
  const keys = new Set([...Object.keys(row.old_data ?? {}), ...Object.keys(row.new_data ?? {})]);
  keys.delete("updated_at");
  return [...keys]
    .filter((k) => JSON.stringify(row.old_data?.[k]) !== JSON.stringify(row.new_data?.[k]))
    .map((k) => [k, row.old_data?.[k], row.new_data?.[k]]);
}

const show = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));

// Owners see the whole org's audit log; managers their branches' rows and their own actions.
export default async function AuditPage({ searchParams }: PageProps<"/audit">) {
  const ctx = await requireEditor();
  const params = await searchParams;
  const t = await getTranslations("audit");
  const locale = (await getLocale()) as Locale;
  const range = dateRange(params, 30);
  const entity = typeof params.entity === "string" ? params.entity : null;
  const action = typeof params.action === "string" && params.action.length <= 60 ? params.action : null;
  const page = pageFrom(params.page);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("search_audit_log", {
    p_org_id: ctx.org.id, p_from: range.fromTs, p_to: range.toTs, p_entity: entity ?? undefined, p_action: action ?? undefined, p_page: page,
  });
  if (error) throw error;
  const res = data as unknown as { total: number; rows: AuditRow[]; entities: string[] };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">{t("title")}</h1>
        <p className="text-muted-foreground">{ctx.role === "owner" ? t("descriptionOwner") : t("descriptionManager")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <DateRange from={range.from} to={range.to} />
        <FilterSelect param="entity" label={t("entity")} options={[{ value: null, label: t("allEntities") }, ...res.entities.sort().map((e) => ({ value: e, label: e }))]} />
        <FilterSelect param="action" label={t("action")}
          options={[{ value: null, label: t("allActions") }, ...["insert", "update", "delete", "pin.failed", "held_order.resume", "shift.variance_approved", "till_key.enroll"].map((a) => ({ value: a, label: a }))]} />
      </div>
      <Card>
        <CardContent className="overflow-x-auto p-0">
          {res.rows.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{t("empty")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("when")}</TableHead>
                  <TableHead>{t("actor")}</TableHead>
                  <TableHead>{t("action")}</TableHead>
                  <TableHead>{t("entity")}</TableHead>
                  <TableHead>{t("changes")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {res.rows.map((r) => {
                  const diff = changes(r);
                  return (
                    <TableRow key={r.id} className="align-top">
                      <TableCell className="whitespace-nowrap">{formatDateTime(r.at, locale, { dateStyle: "short", timeStyle: "medium" })}</TableCell>
                      <TableCell>{r.actor_name ?? (r.actor_id ? "—" : t("system"))}</TableCell>
                      <TableCell dir="ltr">{r.action}</TableCell>
                      <TableCell dir="ltr">{r.entity}</TableCell>
                      <TableCell>
                        <details>
                          <summary className="cursor-pointer text-sm">{t("fields", { count: String(diff.length) })}</summary>
                          <dl dir="ltr" className="mt-2 grid max-w-xl grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs">
                            {diff.map(([k, a, b]) => (
                              <div key={k} className="contents">
                                <dt className="font-semibold">{k}</dt>
                                <dd className="break-all">
                                  {r.old_data && <span className="text-destructive line-through">{show(a)}</span>} {r.new_data && <span>{show(b)}</span>}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        </details>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <ListPagination page={page} pageSize={50} total={res.total} searchParams={params} pathname="/audit" />
    </div>
  );
}
