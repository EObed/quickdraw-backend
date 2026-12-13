// syncQuestions against the test database. A made-up category ("Sync Test", keys "synctest-…") is
// passed alongside the real question files, so the real questions other tests use stay active.

import { afterEach, describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import type { SeedQuestion } from "./question-file.schema.js";
import { loadQuestionFiles, type LoadedQuestionFile } from "./question-files.js";
import { syncQuestions } from "./question-sync.js";

const real = loadQuestionFiles().files;
const realCount = real.reduce((sum, f) => sum + f.data.questions.length, 0);

const question = (n: number, changes: Partial<SeedQuestion> = {}): SeedQuestion => ({
  key: `synctest-${n}`,
  difficulty: "easy",
  text: `Sync test question ${n}?`,
  options: [`Right ${n}`, `Wrong A ${n}`, `Wrong B ${n}`, `Wrong C ${n}`],
  correctIndex: 0,
  explanation: `Because ${n}.`,
  ...changes,
});

const file = (questions: SeedQuestion[], category = "Sync Test"): LoadedQuestionFile => ({
  fileName: `${category}.json`,
  data: { category, description: "Questions for the sync tests.", questions },
});

// Syncs the real files plus these made-up ones, two questions per batch to exercise batching.
const sync = (...extra: LoadedQuestionFile[]) => syncQuestions(prisma, [...real, ...extra], 2);

const stored = (n: number) =>
  prisma.question.findUniqueOrThrow({
    where: { seedKey: `synctest-${n}` },
    include: { options: true, category: true },
  });

afterEach(async () => {
  // Options go with their questions (onDelete: Cascade).
  await prisma.question.deleteMany({ where: { seedKey: { startsWith: "synctest-" } } });
  await prisma.category.deleteMany({ where: { name: { in: ["Sync Test", "Sync Test 2"] } } });
});

describe("syncQuestions", () => {
  it("creates new questions with their options, in batches", async () => {
    const counts = await sync(file([1, 2, 3, 4, 5].map((n) => question(n))));

    expect(counts).toEqual({ created: 5, updated: 0, unchanged: realCount, deactivated: 0 });
    const third = await stored(3);
    expect(third).toMatchObject({ text: "Sync test question 3?", isActive: true });
    expect(third.category.name).toBe("Sync Test");
    expect(third.options).toHaveLength(4);
    expect(third.options.filter((o) => o.isCorrect).map((o) => o.text)).toEqual(["Right 3"]);
  });

  it("writes nothing the second time when nothing changed", async () => {
    const questions = file([1, 2, 3].map((n) => question(n)));
    await sync(questions);
    const before = await stored(2);

    const counts = await sync(questions);

    expect(counts).toEqual({ created: 0, updated: 0, unchanged: realCount + 3, deactivated: 0 });
    // The same rows as before: not deleted and recreated.
    expect((await stored(2)).options.map((o) => o.id).sort()).toEqual(
      before.options.map((o) => o.id).sort(),
    );
  });

  it("updates a question whose text, difficulty, explanation or options changed", async () => {
    await sync(file([1, 2].map((n) => question(n))));

    const counts = await sync(
      file([
        question(1, { text: "A better question 1?", difficulty: "hard" }),
        question(2, {
          options: ["Right 2", "Wrong A 2", "Wrong B 2", "A new wrong"],
          correctIndex: 0,
        }),
      ]),
    );

    expect(counts).toMatchObject({ created: 0, updated: 2 });
    expect(await stored(1)).toMatchObject({ text: "A better question 1?", difficulty: "hard" });
    expect((await stored(2)).options.map((o) => o.text).sort()).toEqual(
      ["A new wrong", "Right 2", "Wrong A 2", "Wrong B 2"].sort(),
    );
  });

  it("treats the same options in another order as unchanged", async () => {
    await sync(file([question(1)]));
    const counts = await sync(
      file([
        question(1, {
          options: ["Wrong C 1", "Right 1", "Wrong B 1", "Wrong A 1"],
          correctIndex: 1,
        }),
      ]),
    );
    expect(counts).toMatchObject({ updated: 0, unchanged: realCount + 1 });
  });

  it("notices when the correct option changes, even with the same four texts", async () => {
    await sync(file([question(1)]));
    const counts = await sync(file([question(1, { correctIndex: 2 })]));

    expect(counts).toMatchObject({ updated: 1 });
    const correct = (await stored(1)).options.filter((o) => o.isCorrect).map((o) => o.text);
    expect(correct).toEqual(["Wrong B 1"]);
  });

  it("deactivates a question removed from the files, and brings it back when re-added", async () => {
    await sync(file([1, 2].map((n) => question(n))));

    expect(await sync(file([question(1)]))).toMatchObject({ deactivated: 1 });
    expect((await stored(2)).isActive).toBe(false);

    expect(await sync(file([1, 2].map((n) => question(n))))).toMatchObject({ updated: 1 });
    expect((await stored(2)).isActive).toBe(true);
  });

  it("moves a question to another category", async () => {
    await sync(file([question(1)]));

    const counts = await sync(file([question(2)]), file([question(1)], "Sync Test 2"));

    expect(counts).toMatchObject({ created: 1, updated: 1 });
    expect((await stored(1)).category.name).toBe("Sync Test 2");
  });
});
