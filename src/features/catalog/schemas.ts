import { z } from "zod";

// Error messages are translation keys under "<namespace>.errors".
const optionalName = z
  .string()
  .trim()
  .max(100, "nameEn")
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();

export const categorySchema = z.object({
  nameAr: z.string().trim().min(1, "nameAr").max(100, "nameAr"),
  nameEn: optionalName,
});
export type CategoryInput = z.input<typeof categorySchema>;
