import { z } from "zod";

// Error messages are translation keys under "auth.errors".
export const loginSchema = z.object({
  email: z.email("email"),
  password: z.string().min(1, "password"),
});

export const signupSchema = z.object({
  fullName: z.string().trim().min(2, "fullName").max(100, "fullName"),
  email: z.email("email"),
  password: z.string().min(8, "password").max(72, "password"),
});
