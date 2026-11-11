import { scrubBreadcrumb, scrubEvent } from "@/lib/sentry-scrub";

// Options shared by the browser, Node and edge SDKs. Errors only (no tracing, no Session Replay), no
// default PII, everything scrubbed before it leaves (src/lib/sentry-scrub.ts).
export const sentryOptions = {
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.VERCEL_ENV ?? "development",
  release: process.env.NEXT_PUBLIC_APP_VERSION,
  sendDefaultPii: false,
  tracesSampleRate: 0,
  maxBreadcrumbs: 50,
  beforeSend: scrubEvent,
  beforeSendTransaction: scrubEvent,
  beforeBreadcrumb: scrubBreadcrumb,
} as const;
