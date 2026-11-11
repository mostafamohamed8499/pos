# Backup and restore

## What is backed up

| Data | How | Kept |
|---|---|---|
| Postgres (all schemas, auth users) | Supabase daily backups, **Pro plan only** | 7 days |
| Postgres, off-platform copy | monthly logical dump (below), stored outside Supabase | 12 months |
| Storage objects (`product-images`, `cash-receipts`, `billing-receipts`) | **not in database backups**; monthly copy over the S3 endpoint | 12 months |
| Code, migrations | GitHub | — |

Production should add point-in-time recovery (PITR, paid add-on): daily backups alone can lose up to 24 h of sales.

**Staging today:** the Supabase organisation is on the Free plan (project cost was $0), so staging has **no daily backups** until the organisation is upgraded to Pro.

Targets for production: RPO 24 h without PITR (minutes with it), RTO 2 h. Only the owner of the Supabase organisation runs a restore.

## Logical dump

The database password comes from the dashboard (Database → Settings); the CLI asks for it.

```bash
pnpm exec supabase db dump --linked -f backup/roles.sql --role-only
pnpm exec supabase db dump --linked -f backup/schema.sql
pnpm exec supabase db dump --linked -f backup/data.sql --data-only --use-copy
```

`backup/` is not in the repo: move the files to encrypted storage. They hold customer data and password hashes.

## Storage copy

Dashboard → Storage → S3 connection gives the endpoint and access keys.

```bash
rclone sync supabase:product-images  backup/storage/product-images
rclone sync supabase:cash-receipts   backup/storage/cash-receipts
rclone sync supabase:billing-receipts backup/storage/billing-receipts
```

## Restore

- **From a daily backup:** dashboard → Database → Backups → Restore. It replaces the whole database; tills keep selling offline and sync afterwards (sales are idempotent on `client_uuid`, so re-sent sales are not doubled).
- **From a dump, into a new project:** create the project, then `psql "$DB_URL" -f roles.sql -f schema.sql`, then `psql "$DB_URL" -c "set session_replication_role = replica" -f data.sql` (triggers off, so ledgers and rollups load as they were). Copy storage back with `rclone sync`. Point the app's `NEXT_PUBLIC_SUPABASE_URL` and keys at the new project and redeploy.
- After any restore: `select private.rebuild_report_rollups(id) from organizations;` if rollups look off, and check `/sync` for refused sales.

## Restore test

Not run yet. It needs real rows, so it follows the staging smoke test:

1. Dump staging (three files above).
2. Restore into local Docker Supabase (`pnpm exec supabase db reset`, then load `data.sql` as above).
3. Compare row counts per table with staging: `orders`, `order_items`, `payments`, `shifts`, `inventory_movements`, `audit_log`, `billing_invoices`.
4. Sign in to the local app against the restored copy.

Record the date, counts and time taken here.
