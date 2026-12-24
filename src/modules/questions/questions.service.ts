import { prisma } from "../../db/prisma.js";
import type { CategoriesData } from "../../shared/api.js";
import { allowedQuestionCounts } from "../../shared/game.js";
import { AppError } from "../../utils/app-error.js";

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
    mixedBag: {
      questionCount: totalActive,
      allowedQuestionCounts: allowedQuestionCounts(totalActive),
    },
  };
}

// Throws unless the chosen category (or Mixed Bag) has enough active questions for questionCount + the
// shootout reserve. Used when a room is created and at a rematch. When creating a room this is also
// the first query of the request, so it wakes up a sleeping database early (G25).
export async function checkEnoughQuestions(
  categoryId: string | null,
  questionCount: number,
): Promise<void> {
  if (categoryId !== null) {
    const category = await prisma.category.findUnique({
      where: { id: categoryId },
      select: { id: true },
    });
    if (!category) throw new AppError("validationError", "categoryId: Unknown category");
  }

  const available = await prisma.question.count({
    where: { isActive: true, ...(categoryId !== null && { categoryId }) },
  });
  if (!allowedQuestionCounts(available).some((count) => count === questionCount)) {
    throw new AppError(
      "notEnoughQuestions",
      `Not enough questions for a ${questionCount}-question game (${available} available)`,
    );
  }
}

export type PickQuestionsOptions = {
  // null = Mixed Bag (any category).
  categoryId: string | null;
  limit: number;
  // Questions already used in this game, so a shootout never repeats one (§24.2).
  excludeIds?: string[];
};

// Picks up to `limit` random active questions, in random order. May return fewer if the pool is small;
// the caller decides whether that is enough.
// SERVER ONLY: the result includes isCorrect so the engine can build snapshots. Never send it to a client.
export async function pickRandomQuestions({
  categoryId,
  limit,
  excludeIds = [],
}: PickQuestionsOptions) {
  // Prisma has no random ordering, so this one query is raw SQL. The ${} values are sent as
  // parameters, never pasted into the SQL text, so they cannot inject SQL.
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Question"
    WHERE "isActive" = true
      AND (${categoryId}::uuid IS NULL OR "categoryId" = ${categoryId}::uuid)
      AND NOT (id = ANY(${excludeIds}::uuid[]))
    ORDER BY random()
    LIMIT ${limit}
  `;
  const ids = rows.map((row) => row.id);

  const questions = await prisma.question.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      text: true,
      difficulty: true,
      explanation: true,
      options: { select: { text: true, isCorrect: true } },
    },
  });

  // findMany does not keep the random order, so put the questions back in it.
  const byId = new Map(questions.map((question) => [question.id, question]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export type PickedQuestion = Awaited<ReturnType<typeof pickRandomQuestions>>[number];
