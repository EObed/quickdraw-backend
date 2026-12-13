// Content checks for the question files, on top of the file shape (guide G6, decided 2026-12-12).
// Errors stop `pnpm questions:check`, CI and the seed. Warnings are only listed: they come from
// rules of thumb that can be wrong (two similar-looking questions may both be fine), so a person
// decides.

import type { SeedQuestion } from "./question-file.schema.js";

// Room for a full sentence and multi-word answers, while answer buttons stay readable on a phone.
export const QUESTION_TEXT_MAX = 200;
export const OPTION_TEXT_MAX = 60;

// Every category aims for 30% easy, 50% medium and 20% hard, within 5 points either way. Only
// checked from 100 questions: a dozen questions can't match a percentage.
export const DIFFICULTY_MIX = { easy: 0.3, medium: 0.5, hard: 0.2 } as const;
export const DIFFICULTY_TOLERANCE = 0.05;
export const DIFFICULTY_MIN_QUESTIONS = 100;

// Shuffled options make these meaningless ("All of the above" may come first).
const POSITIONAL_OPTION = /\b(all|none|both|neither) of (the )?(above|these|those)\b/i;

// Facts that change over time. Fine when a year pins the question down ("In 2010, …").
const TIME_SENSITIVE =
  /\b(currently|the current|latest|this year|this season|nowadays|recently|most recent|reigning|right now)\b/i;
const YEAR = /\b(1\d{3}|20\d{2})\b/;

// Words too common to say whether two questions are about the same thing.
const STOP_WORDS = new Set(
  "a an and are as at be by did do does for from has have how in is it its of on or the this to was were what when where which who whom whose why with".split(
    " ",
  ),
);

export type CheckResult = { errors: string[]; warnings: string[] };

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// True when `phrase` appears in `text` as whole words, ignoring case, accents and punctuation.
function containsPhrase(text: string, phrase: string): boolean {
  const p = normalize(phrase);
  return p.length >= 3 && ` ${normalize(text)} `.includes(` ${p} `);
}

// A word's simple base form, so "championship" matches "champion" and "goals" matches "goal". Rough
// on purpose: it only has to make related wordings look alike, not be correct English.
function stem(word: string): string {
  if (word.length > 6 && word.endsWith("ship")) return word.slice(0, -4);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

// The words that carry a question's meaning, in their base form.
export function meaningfulWords(text: string): Set<string> {
  return new Set(
    normalize(text)
      .split(" ")
      .filter((word) => word && !STOP_WORDS.has(word))
      .map(stem),
  );
}

function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  const all = a.size + b.size - shared;
  return all === 0 ? 0 : shared / all;
}

// Checks one question on its own. `fileSlug` is its file's name without ".json".
export function checkQuestion(question: SeedQuestion, fileSlug: string): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const correct = question.options[question.correctIndex]!;
  const wrong = question.options.filter((_, i) => i !== question.correctIndex);

  if (!question.key.startsWith(`${fileSlug}-`)) {
    errors.push(`key should start with "${fileSlug}-" (the file's name)`);
  }
  if (question.text.length > QUESTION_TEXT_MAX) {
    errors.push(`question is ${question.text.length} characters (at most ${QUESTION_TEXT_MAX})`);
  }
  for (const option of question.options) {
    if (option.length > OPTION_TEXT_MAX) {
      errors.push(`option "${option}" is ${option.length} characters (at most ${OPTION_TEXT_MAX})`);
    }
    if (POSITIONAL_OPTION.test(option)) {
      errors.push(`option "${option}" depends on the order, but options are shuffled`);
    }
  }

  if (
    containsPhrase(question.text, correct) &&
    !wrong.some((w) => containsPhrase(question.text, w))
  ) {
    warnings.push(`the question contains the answer "${correct}"`);
  }
  const timeWord = TIME_SENSITIVE.exec(question.text)?.[0];
  if (timeWord && !YEAR.test(question.text)) {
    warnings.push(`"${timeWord}" may go out of date; pin it to a year or rephrase`);
  }
  const longestWrong = Math.max(...wrong.map((w) => w.length));
  if (correct.length >= 2 * longestWrong && correct.length - longestWrong >= 15) {
    warnings.push(`the answer is much longer than every other option, which gives it away`);
  }
  return { errors, warnings };
}

// Whether a category's difficulty mix is close enough to DIFFICULTY_MIX. Null when it is (or when
// the category is too small to check).
export function checkDifficultyMix(questions: SeedQuestion[]): string | null {
  if (questions.length < DIFFICULTY_MIN_QUESTIONS) return null;
  const parts = Object.entries(DIFFICULTY_MIX).map(([difficulty, target]) => {
    const share = questions.filter((q) => q.difficulty === difficulty).length / questions.length;
    return { difficulty, share, target, off: Math.abs(share - target) > DIFFICULTY_TOLERANCE };
  });
  if (!parts.some((p) => p.off)) return null;
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return (
    "difficulty mix is " +
    parts.map((p) => `${pct(p.share)} ${p.difficulty}`).join(", ") +
    ` (aim for ${parts.map((p) => `${pct(p.target)} ${p.difficulty}`).join(", ")}, ±${pct(DIFFICULTY_TOLERANCE)})`
  );
}

// Pairs of questions in one category that look like the same question: nearly the same wording,
// or the same answer with similar wording. Returns the keys of each pair.
export function findNearDuplicates(questions: SeedQuestion[]): [string, string][] {
  const prepared = questions.map((q) => ({
    key: q.key,
    words: meaningfulWords(q.text),
    answer: normalize(q.options[q.correctIndex]!),
  }));
  const pairs: [string, string][] = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i]!;
      const b = prepared[j]!;
      const score = similarity(a.words, b.words);
      if (score >= 0.8 || (a.answer === b.answer && score >= 0.5)) pairs.push([a.key, b.key]);
    }
  }
  return pairs;
}
