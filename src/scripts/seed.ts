// Loads prisma/seed/questions/*.json into the database: `pnpm db:seed`.
// Safe to run again: questions are matched by their key, never duplicated, and only what changed is
// written (guide G6). Render runs it on every deploy.
import { prisma } from "../db/prisma.js";
import { loadQuestionFiles } from "../modules/questions/question-files.js";
import { syncQuestions } from "../modules/questions/question-sync.js";

const { files, problems } = loadQuestionFiles();

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error("\nSeed stopped before touching the database. Fix the problems above first.");
  process.exit(1);
}

try {
  const started = Date.now();
  const counts = await syncQuestions(prisma, files);
  const total = counts.created + counts.updated + counts.unchanged;
  console.log(
    `✓ Seeded ${total} questions in ${files.length} category file(s). Deactivated ${counts.deactivated}.` +
      ` (${counts.created} new, ${counts.updated} changed, ${counts.unchanged} unchanged;` +
      ` ${((Date.now() - started) / 1000).toFixed(1)} s)`,
  );
} finally {
  await prisma.$disconnect();
}
