import { prisma } from "../../db/prisma.js";
import type { CategoriesData } from "../../shared/api.js";
import { allowedQuestionCounts } from "../../shared/game.js";

// Categories a host can pick, each with the question counts it can support.
// Categories too small for even the shortest game are left out.
export async function listCategories(): Promise<CategoriesData> {
  const [rows, totalActive] = await Promise.all([
    prisma.category.findMany({
      select: {
        id: true,
        name: true,
        description: true,
        _count: { select: { questions: { where: { isActive: true } } } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.question.count({ where: { isActive: true } }),
  ]);

  const categories = rows
    .map(({ _count, ...category }) => ({
      ...category,
      questionCount: _count.questions,
      allowedQuestionCounts: allowedQuestionCounts(_count.questions),
    }))
    .filter((category) => category.allowedQuestionCounts.length > 0);

  return {
    categories,
    mixedBag: { questionCount: totalActive, allowedQuestionCounts: allowedQuestionCounts(totalActive) },
  };
}
