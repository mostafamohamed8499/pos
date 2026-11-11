import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "./sentry.shared";

// Browser error reporting (the till included). Off unless NEXT_PUBLIC_SENTRY_DSN is set at build time.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
if (dsn) {
  Sentry.init({ dsn, ...sentryOptions, integrations: [] });
}

export const onRouterTransitionStart = dsn ? Sentry.captureRouterTransitionStart : () => {};
