// Game constants shared with the frontend.

// The only question counts a host can pick (README Decisions).
export const QUESTION_COUNTS = [10, 15, 20, 25, 30] as const;
export type QuestionCount = (typeof QUESTION_COUNTS)[number];

// Extra questions a game needs on top of questionCount, kept back for a tie-break shootout.
export const SHOOTOUT_RESERVE = 2;

// The question counts a pool of `available` active questions can support.
export function allowedQuestionCounts(available: number): QuestionCount[] {
  return QUESTION_COUNTS.filter((count) => count + SHOOTOUT_RESERVE <= available);
}
