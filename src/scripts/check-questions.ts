// Checks every question file and lists all problems: `pnpm questions:check [folder]`
import { loadQuestionFiles } from "../modules/questions/question-files.js";

const { files, problems, warnings } = loadQuestionFiles(process.argv[2]);

// Warnings never fail the check: they are rules of thumb for a person to look at.
for (const warning of warnings) console.warn(`! ${warning}`);
if (warnings.length > 0)
  console.warn(`${warnings.length} warning(s) to review.
`);

if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error(`\n${problems.length} problem(s) found.`);
  process.exit(1);
}

const total = files.reduce((sum, file) => sum + file.data.questions.length, 0);
console.log(`✓ ${total} questions in ${files.length} category file(s), no problems found.`);
