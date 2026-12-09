// Game constants shared with the frontend.

// The only question counts a host can pick (README Decisions).
export const QUESTION_COUNTS = [10, 15, 20, 25, 30] as const;
export type QuestionCount = (typeof QUESTION_COUNTS)[number];

// Limits and defaults for the other room settings (README Decisions, G2 and G5).
export const QUESTION_DURATION_SEC = { min: 10, max: 60, default: 20 } as const;
export const REVEAL_DURATION_SEC = { min: 3, max: 8, default: 4 } as const;
export const MAX_PLAYERS = { min: 2, max: 12, default: 12 } as const;
export const DISPLAY_NAME_LENGTH = { min: 1, max: 20 } as const;

// Room codes (G12): 6 characters without look-alikes (no 0, O, 1, I, L), e.g. K7QX2M.
export const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const ROOM_CODE_LENGTH = 6;

// Extra questions a game needs on top of questionCount, kept back for a tie-break shootout.
export const SHOOTOUT_RESERVE = 2;

// The question counts a pool of `available` active questions can support.
export function allowedQuestionCounts(available: number): QuestionCount[] {
  return QUESTION_COUNTS.filter((count) => count + SHOOTOUT_RESERVE <= available);
}
