# [POS_NAME]

Multi-tenant point of sale for Egyptian retail shops (Arabic-first, by-weight + by-unit selling).
Architecture, rules and roadmap: see [CLAUDE.md](CLAUDE.md).

## Requirements

- Node 24+, pnpm 12+
- Docker Desktop (running) for local Supabase

## First-time setup

```bash
pnpm install
pnpm exec supabase start     # first run downloads the Supabase images
pnpm db:reset                # migrations + demo seed
cp .env.example .env.local   # then fill the keys from: pnpm exec supabase status -o env
                             # (PUBLISHABLE_KEY, and SERVICE_ROLE_KEY for staff/till pairing; server only;
                             #  SMTP_* defaults point at Mailpit). Production: see "Launch checklist" in CLAUDE.md.
pnpm dev
```

Open http://localhost:3000 and sign up, or use a demo account from `supabase/seed.sql`.
Local emails (invitations, owner notices, sign-in links) land in Mailpit at http://127.0.0.1:54324 (SMTP on 54325).
Auth email templates live in `supabase/templates/`; production needs the same templates and the
`/auth/confirm**` redirect URL in the Supabase dashboard.

## Checks

```bash
pnpm typecheck && pnpm lint
pnpm test        # unit tests (Vitest)
pnpm test:db     # database tests (pgTAP): RLS, tenant isolation, roles, onboarding, ledger
pnpm build
```

After changing the schema: add a new migration, then `pnpm db:reset && pnpm test:db && pnpm db:types`.
