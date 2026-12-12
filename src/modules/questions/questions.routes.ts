import { Router } from "express";
import { categoriesLimiter } from "../../middleware/rate-limit.js";
import type { CategoriesData, SuccessResponse } from "../../shared/api.js";
import { listCategories } from "./questions.service.js";

export const questionsRouter = Router();

questionsRouter.get("/categories", categoriesLimiter, async (_req, res) => {
  const body: SuccessResponse<CategoriesData> = { ok: true, data: await listCategories() };
  res.json(body);
});
