import type messages from "@/messages/ar.json";
import type { Locale } from "./config";

// Type-checks every t("...") key against the Arabic messages (the source of truth).
declare module "next-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: typeof messages;
  }
}
