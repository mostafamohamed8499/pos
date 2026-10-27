import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

// Cache Components is off on purpose: every screen sits behind login and is
// per-user, so there is no static shell to gain, and the locale cookie must be
// read in the root layout to set <html lang dir>.
const nextConfig: NextConfig = {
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

export default withNextIntl(nextConfig);
