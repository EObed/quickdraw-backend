import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { questionFileSchema, type QuestionFile } from "./question-file.schema.js";

export const QUESTIONS_DIR = path.resolve(import.meta.dirname, "../../../prisma/seed/questions");

export type LoadedQuestionFile = { fileName: string; data: QuestionFile };

// "Ama  " and "ama" count as the same text.
const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

// ["questions", 3, "options"] → "questions[3].options"
const formatPath = (parts: PropertyKey[]) =>
  parts
    .map((part, i) => (typeof part === "number" ? `[${part}]` : `${i ? "." : ""}${String(part)}`))
    .join("") || "file";

// Reads and checks every question file (guide G6). Returns the valid files and every problem found.
export function loadQuestionFiles(dir = QUESTIONS_DIR) {
  const files: LoadedQuestionFile[] = [];
  const problems: string[] = [];

  const fileNames = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (fileNames.length === 0) problems.push(`no .json files found in ${dir}`);

  // 1. Each file on its own: valid JSON and the right shape.
  for (const fileName of fileNames) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(path.join(dir, fileName), "utf8"));
    } catch (err) {
      problems.push(`${fileName}: not valid JSON (${(err as Error).message})`);
      continue;
    }

    const parsed = questionFileSchema.safeParse(json);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        problems.push(`${fileName} › ${formatPath(issue.path)}: ${issue.message}`);
      }
      continue;
    }
    files.push({ fileName, data: parsed.data });
  }

  // 2. Checks across questions and files. Each map remembers where a value was first seen.
  const categories = new Map<string, string>();
  const keys = new Map<string, string>();
  const texts = new Map<string, string>();

  for (const { fileName, data } of files) {
    const category = normalize(data.category);
    const otherFile = categories.get(category);
    if (otherFile)
      problems.push(`${fileName}: category "${data.category}" is also in ${otherFile}`);
    else categories.set(category, fileName);

    data.questions.forEach((question, i) => {
      const where = `${fileName} › questions[${i}] (${question.key})`;

      const options = new Set<string>();
      for (const option of question.options) {
        if (options.has(normalize(option))) problems.push(`${where}: duplicate option "${option}"`);
        options.add(normalize(option));
      }

      const sameKey = keys.get(question.key);
      if (sameKey) problems.push(`${where}: key is also used by ${sameKey}`);
      else keys.set(question.key, where);

      const sameText = texts.get(normalize(question.text));
      if (sameText) problems.push(`${where}: same text as ${sameText}`);
      else texts.set(normalize(question.text), where);
    });
  }

  return { files, problems };
}
