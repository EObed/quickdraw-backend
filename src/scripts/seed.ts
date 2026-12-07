// Loads prisma/seed/questions/*.json into the database: `pnpm db:seed`.
// Safe to run again: questions are upserted by their key, never duplicated (guide G6).
import { prisma } from "../db/prisma.js";
import { loadQuestionFiles } from "../modules/questions/question-files.js";

const { files, problems } = loadQuestionFiles();

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error("\nSeed stopped before touching the database. Fix the problems above first.");
  process.exit(1);
}

try {
  const keysInFiles: string[] = [];

  // One transaction: if anything fails, nothing is saved.
  const deactivated = await prisma.$transaction(
    async (tx) => {
      for (const { data } of files) {
        const category = await tx.category.upsert({
          where: { name: data.category },
          create: { name: data.category, description: data.description },
          update: { description: data.description },
        });

        for (const q of data.questions) {
          keysInFiles.push(q.key);
          const fields = {
            categoryId: category.id,
            text: q.text,
            difficulty: q.difficulty,
            explanation: q.explanation,
            isActive: true,
          };
          const question = await tx.question.upsert({
            where: { seedKey: q.key },
            create: { seedKey: q.key, ...fields },
            update: fields,
          });

          // Options have no keys of their own, so replace all four. Games use snapshots, not these rows.
          await tx.questionOption.deleteMany({ where: { questionId: question.id } });
          await tx.questionOption.createMany({
            data: q.options.map((text, i) => ({
              questionId: question.id,
              text,
              isCorrect: i === q.correctIndex,
            })),
          });
        }
      }

      // Questions removed from the files stay in the database but are never picked again.
      const { count } = await tx.question.updateMany({
        where: { seedKey: { notIn: keysInFiles }, isActive: true },
        data: { isActive: false },
      });
      return count;
    },
    { timeout: 60_000 },
  );

  console.log(
    `✓ Seeded ${keysInFiles.length} questions in ${files.length} category file(s). Deactivated ${deactivated}.`,
  );
} finally {
  await prisma.$disconnect();
}
