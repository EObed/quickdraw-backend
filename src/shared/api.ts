import type { ErrorResponse } from "./errors.js";
import type { QuestionCount } from "./game.js";

// Every HTTP reply and socket ack is either `{ ok: true, data }` or `{ ok: false, code, message }`.
export type SuccessResponse<T> = { ok: true; data: T };
export type ApiResponse<T> = SuccessResponse<T> | ErrorResponse;

// GET /api/categories
export type CategorySummary = {
  id: string;
  name: string;
  description: string;
  questionCount: number;
  allowedQuestionCounts: QuestionCount[];
};

export type CategoriesData = {
  categories: CategorySummary[];
  // Mixed Bag draws from every active question (categoryId = null).
  mixedBag: { questionCount: number; allowedQuestionCounts: QuestionCount[] };
};
