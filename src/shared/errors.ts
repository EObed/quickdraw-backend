// Error codes shared with the frontend (guide G18, camelCase per README Decisions). The frontend copies this folder.

export const ERROR_STATUS = {
  // The request could not be read at all (broken JSON, body too large).
  badRequest: 400,
  // The request was readable but a value breaks the rules (Zod, unknown category).
  validationError: 422,
  unauthorized: 401,
  notHost: 403,
  notInShootout: 403,
  notPlaying: 403,
  notFound: 404,
  roomNotFound: 404,
  roomFull: 409,
  nameTaken: 409,
  gameAlreadyStarted: 409,
  notEnoughQuestions: 409,
  notEnoughPlayers: 409,
  questionClosed: 409,
  alreadyAnswered: 409,
  gameNotFinished: 409,
  rateLimited: 429,
  internalError: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export const DEFAULT_ERROR_MESSAGES: Record<ErrorCode, string> = {
  badRequest: "The request could not be read",
  validationError: "The request is not valid",
  unauthorized: "You need to join the room first",
  notHost: "Only the host can do that",
  notInShootout: "Only shootout players can answer",
  notPlaying: "Spectators can't answer",
  notFound: "Not found",
  roomNotFound: "Room not found",
  roomFull: "This room is full",
  nameTaken: "That name is already taken in this room",
  gameAlreadyStarted: "This game has already started",
  notEnoughQuestions: "There are not enough questions for this game",
  notEnoughPlayers: "You need at least 2 players to start",
  questionClosed: "This question is closed",
  alreadyAnswered: "You have already answered this question",
  gameNotFinished: "This game hasn't finished yet",
  rateLimited: "Too many requests, please slow down",
  internalError: "Something went wrong",
};

export type ErrorResponse = { ok: false; code: ErrorCode; message: string };
