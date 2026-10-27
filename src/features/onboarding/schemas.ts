import { z } from "zod";

// Error messages are translation keys under "onboarding.errors".
export const onboardingSchema = z.object({
  orgName: z.string().trim().min(2, "orgName").max(100, "orgName"),
  storeName: z.string().trim().min(1, "storeName").max(100, "storeName"),
  storePhone: z
    .string()
    .trim()
    .regex(/^(\+?[0-9]{6,15})?$/, "storePhone")
    .optional(),
  storeAddress: z.string().trim().max(300).optional(),
});
