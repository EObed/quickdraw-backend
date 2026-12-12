// Brings the database's questions in line with the question files (guide G6), for `pnpm db:seed`.
// Built for thousands of questions: it reads what is stored once, then writes only what changed, in
// batches. New questions are bulk-inserted; changed ones are updated; questions removed from the
// files are deactivated (never deleted: past games point at them). Each batch commits on its own,
// so a run that fails halfway leaves the rest for the next run, which is safe to repeat.

import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { LoadedQuestionFile } from "./question-files.js";
import type { SeedQuestion } from "./question-file.schema.js";

export type SyncCounts = {
  created: number;
  updated: number;
  unchanged: number;
  deactivated: number;
};

// How many questions go into one transaction. Small enough to stay well inside time limits.
export const SYNC_BATCH_SIZE = 500;

// Everything about a question the files decide, in a form that can be compared.
type Desired = {
  categoryId: string;
  text: string;
  difficulty: SeedQuestion["difficulty"];
  explanation: string;
  options: { text: string; isCorrect: boolean }[];
};

function desiredOf(question: SeedQuestion, categoryId: string): Desired {
  return {
    categoryId,
    text: question.text,
    difficulty: question.difficulty,
    explanation: question.explanation,
    options: question.options.map((text, i) => ({ text, isCorrect: i === question.correctIndex })),
  };
}

// Options have no order of their own (games shuffle them), so compare them as a sorted list.
const optionsKey = (options: { text: string; isCorrect: boolean }[]) =>
  JSON.stringify(options.map((o) => [o.text, o.isCorrect]).sort());

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

export async function syncQuestions(
  prisma: PrismaClient,
  files: LoadedQuestionFile[],
  batchSize = SYNC_BATCH_SIZE,
): Promise<SyncCounts> {
  // Categories: a handful, so one upsert each.
  const categoryIds = new Map<string, string>();
  for (const { data } of files) {
    const category = await prisma.category.upsert({
      where: { name: data.category },
      create: { name: data.category, description: data.description },
      update: { description: data.description },
      select: { id: true },
    });
    categoryIds.set(data.category, category.id);
  }

  // Everything stored, in one read.
  const stored = await prisma.question.findMany({
    select: {
      id: true,
      seedKey: true,
      categoryId: true,
      text: true,
      difficulty: true,
      explanation: true,
      isActive: true,
      options: { select: { text: true, isCorrect: true } },
    },
  });
  const storedByKey = new Map(stored.map((q) => [q.seedKey, q]));

  const toCreate: { key: string; desired: Desired }[] = [];
  const toUpdate: { id: string; desired: Desired }[] = [];
  let unchanged = 0;
  const keysInFiles = new Set<string>();

  for (const { data } of files) {
    const categoryId = categoryIds.get(data.category)!;
    for (const question of data.questions) {
      keysInFiles.add(question.key);
      const desired = desiredOf(question, categoryId);
      const current = storedByKey.get(question.key);
      if (!current) {
        toCreate.push({ key: question.key, desired });
      } else if (
        current.categoryId !== desired.categoryId ||
        current.text !== desired.text ||
        current.difficulty !== desired.difficulty ||
        current.explanation !== desired.explanation ||
        !current.isActive ||
        optionsKey(current.options) !== optionsKey(desired.options)
      ) {
        toUpdate.push({ id: current.id, desired });
      } else {
        unchanged++;
      }
    }
  }

  // New questions and their options: two bulk inserts per batch, in one transaction.
  for (const batch of chunks(toCreate, batchSize)) {
    const rows = batch.map(({ key, desired }) => ({ id: randomUUID(), key, desired }));
    await prisma.$transaction([
      prisma.question.createMany({
        data: rows.map(({ id, key, desired }) => ({
          id,
          seedKey: key,
          categoryId: desired.categoryId,
          text: desired.text,
          difficulty: desired.difficulty,
          explanation: desired.explanation,
          isActive: true,
        })),
      }),
      prisma.questionOption.createMany({
        data: rows.flatMap(({ id, desired }) =>
          desired.options.map((option) => ({ questionId: id, ...option })),
        ),
      }),
    ]);
  }

  // Changed questions: update each one and replace its four options (games use snapshots, not these
  // rows), a batch per transaction.
  for (const batch of chunks(toUpdate, batchSize)) {
    await prisma.$transaction(
      batch.flatMap(({ id, desired }) => [
        prisma.question.update({
          where: { id },
          data: {
            categoryId: desired.categoryId,
            text: desired.text,
            difficulty: desired.difficulty,
            explanation: desired.explanation,
            isActive: true,
          },
        }),
        prisma.questionOption.deleteMany({ where: { questionId: id } }),
        prisma.questionOption.createMany({
          data: desired.options.map((option) => ({ questionId: id, ...option })),
        }),
      ]),
    );
  }

  // Questions no longer in the files stay in the database but are never picked again.
  const removed = stored.filter((q) => q.isActive && !keysInFiles.has(q.seedKey)).map((q) => q.id);
  for (const batch of chunks(removed, batchSize)) {
    await prisma.question.updateMany({ where: { id: { in: batch } }, data: { isActive: false } });
  }

  return {
    created: toCreate.length,
    updated: toUpdate.length,
    unchanged,
    deactivated: removed.length,
  };
}
