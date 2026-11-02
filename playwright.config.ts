import { defineConfig, devices } from "@playwright/test";

// Offline end-to-end tests of the till. They need the production build (the service worker only
// registers there) and the local Supabase with its seed: `pnpm build && pnpm test:e2e`.
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3100",
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "pnpm start -p 3100",
    url: "http://localhost:3100/login",
    // Never a leftover server: it may be serving an older build (merge gate in CLAUDE.md).
    reuseExistingServer: false,
    timeout: 120_000,
    // Test-only: the mock payment gateway and the billing cron (tests/e2e/billing.ts has the same values).
    env: {
      BILLING_MOCK_ENABLED: "1",
      BILLING_MOCK_SECRET: "e2e-mock-secret-0123456789abcdef0123",
      CRON_SECRET: "e2e-cron-secret-0123456789",
    },
  },
});
