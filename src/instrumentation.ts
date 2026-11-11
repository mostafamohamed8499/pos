import * as Sentry from "@sentry/nextjs";
import { sentryOptions } from "./sentry.shared";

// Server and edge error reporting. Off unless SENTRY_DSN is set: the app runs the same without it.
export function register() {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  Sentry.init({ dsn, ...sentryOptions });
}

export const onRequestError: typeof Sentry.captureRequestError = (...args) => {
  if (process.env.SENTRY_DSN) Sentry.captureRequestError(...args);
};
