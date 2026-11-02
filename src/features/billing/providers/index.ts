import "server-only";
import { manualProvider } from "./manual";
import { mockProvider } from "./mock";
import type { PaymentProvider, ProviderId } from "./types";

// The registry. A provider must also be listed in platform_settings.providers before the database
// accepts payments through it ("mock" is turned on by SQL in test databases only).

/** The mock gateway runs only with BILLING_MOCK_ENABLED=1 and a secret: never set them in production. */
export function mockEnabled(): boolean {
  return process.env.BILLING_MOCK_ENABLED === "1" && (process.env.BILLING_MOCK_SECRET ?? "").length >= 32;
}

export function getProvider(id: string): PaymentProvider | null {
  if (id === "manual") return manualProvider;
  if (id === "mock" && mockEnabled()) return mockProvider(process.env.BILLING_MOCK_SECRET!);
  return null;
}

export const PROVIDER_IDS: ProviderId[] = ["manual", "mock"];
export type { PaymentProvider, ProviderId } from "./types";
