import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { withSentryConfig } from "@sentry/nextjs/config";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

// Cache Components is off on purpose: every screen sits behind login and is
// per-user, so there is no static shell to gain, and the locale cookie must be
// read in the root layout to set <html lang dir>.
const nextConfig: NextConfig = {
  // Invitation tokens and sign-in token hashes travel in these URLs: never leak them as a Referer.
  async headers() {
    const noReferrer = [{ key: "Referrer-Policy", value: "no-referrer" }];
    return [
      { source: "/invite/:path*", headers: noReferrer },
      { source: "/auth/confirm", headers: noReferrer },
      { source: "/pair", headers: noReferrer },
      // A new service worker must reach tills right away (the browser re-checks it on every load).
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
  experimental: {
    serverActions: {
      // Product import sends up to 5,000 rows to a Server Action.
      bodySizeLimit: "10mb",
    },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

const config = withNextIntl(nextConfig);

// Source maps go to Sentry only when a build has SENTRY_AUTH_TOKEN (+ SENTRY_ORG / SENTRY_PROJECT); without
// it the build is unchanged. The SDK itself is turned on by the DSN env vars (src/instrumentation*.ts).
export default process.env.SENTRY_AUTH_TOKEN
  ? withSentryConfig(config, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: true,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
      telemetry: false,
    })
  : config;
