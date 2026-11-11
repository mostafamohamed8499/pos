# Staging

| | |
|---|---|
| App | https://pos-staging-theta.vercel.app |
| Vercel | team `opus` (`opus-3fc4`), project `pos-staging`, production branch `deploy-staging`, region `fra1` |
| Supabase | project `pos-staging`, ref `whulmgfjyqkacjklbpyh`, Frankfurt (`eu-central-1`) |
| Email | Resend SMTP, test sender `onboarding@resend.dev` (delivers only to the Resend account's own address) until a domain is bought |

Staging is its own Vercel project so that Vercel Cron (production deployments only) calls it. Production gets a separate project and Supabase project at launch.

## Deploy

Push to `deploy-staging`. Vercel builds and aliases the staging URL. To redeploy without a commit (after an env var change):

```bash
npx vercel@50.1.3 redeploy pos-staging-theta.vercel.app --scope opus-3fc4
```

`vercel link` rewrites `.env.local`. If you run it, rebuild `.env.local` from `.env.example` and `pnpm exec supabase status -o env`.

## Database

```bash
pnpm exec supabase link --project-ref whulmgfjyqkacjklbpyh
pnpm exec supabase db push --linked        # migrations only; seed.sql never runs
pnpm exec supabase config push --project-ref whulmgfjyqkacjklbpyh   # [remotes.staging] in supabase/config.toml
```

`config push` reads `RESEND_API_KEY` from the gitignored `supabase/.env` (the SMTP password). Plans and platform settings come from the migrations; there is no demo data.

## Environment variables (Vercel, Production)

Names only; values live in Vercel.

- Public: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_SENTRY_ENVIRONMENT`
- Config: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_FROM`
- Sensitive: `SUPABASE_SERVICE_ROLE_KEY`, `SMTP_PASS` (Resend API key), `CRON_SECRET`
- Optional: `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `NEXT_PUBLIC_APP_VERSION`
- Never set: `BILLING_MOCK_ENABLED`, `BILLING_MOCK_SECRET`

A Sensitive variable can't be read back or edited: remove it and add it again.

```bash
npx vercel@50.1.3 env rm CRON_SECRET production --yes --scope opus-3fc4
openssl rand -hex 32 | tr -d '\n' | npx vercel@50.1.3 env add CRON_SECRET production --sensitive --scope opus-3fc4
```

Then redeploy.

## Crons (`vercel.json`)

| Path | Schedule | Does |
|---|---|---|
| `/api/billing/cron` | hourly | `billing_tick` + pending emails |
| `/api/email/cron` | every 10 min | retries `private.email_outbox` (backoff 5 min → 12 h, 8 tries; then `/admin/emails`) |

Vercel sends `Authorization: Bearer $CRON_SECRET`. Both routes answer 401 without it. Both paths are public in `src/lib/supabase/proxy.ts` (they authenticate themselves); a new cron route must be added there or it is redirected to `/login`.

## Super admin

1. Supabase dashboard → Authentication → Add user (auto-confirm, own password).
2. `insert into public.platform_admins (user_id) select id from auth.users where email = '<address>';`
3. Sign in, open `/admin`, enroll TOTP at `/admin/mfa`.

## When the domain is bought

1. Resend: add the domain, publish its SPF, DKIM and DMARC records, wait for "verified".
2. `SMTP_FROM` in Vercel and `admin_email` in `[remotes.staging.auth.email.smtp]` → an address on that domain; `config push`.
3. Vercel: add `staging.<domain>`; update `NEXT_PUBLIC_SITE_URL` and the `site_url` / redirect URLs in `[remotes.staging.auth]`; `config push`; redeploy.
