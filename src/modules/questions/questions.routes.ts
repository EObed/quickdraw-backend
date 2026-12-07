import { Router } from "express";
import type { CategoriesData, SuccessResponse } from "../../shared/api.js";
import { listCategories } from "./questions.service.js";

export const questionsRouter = Router();

questionsRouter.get("/categories", async (_req, res) => {
  const body: SuccessResponse<CategoriesData> = { ok: true, data: await listCategories() };
  res.json(body);
});
