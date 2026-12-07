import { z } from "zod";
import { Difficulty } from "../../generated/prisma/enums.js";

// Shape of one file in prisma/seed/questions/*.json (guide G6). One file per category.

export const seedQuestionSchema = z.strictObject({
  // Stable id you write yourself, e.g. "science-001". The seed updates by this key.
  key: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "use lower-case letters, digits and dashes"),
  difficulty: z.enum(Difficulty),
  text: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).length(4),
  correctIndex: z.number().int().min(0).max(3),
  explanation: z.string().trim().min(1),
});

export const questionFileSchema = z.strictObject({
  category: z.string().trim().min(1),
  description: z.string().trim().min(1),
  questions: z.array(seedQuestionSchema).min(1),
});

export type SeedQuestion = z.infer<typeof seedQuestionSchema>;
export type QuestionFile = z.infer<typeof questionFileSchema>;
