// Error codes shared with the frontend (guide G18). The frontend copies this folder.

export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  NOT_HOST: 403,
  NOT_IN_SHOOTOUT: 403,
  NOT_FOUND: 404,
  ROOM_NOT_FOUND: 404,
  ROOM_FULL: 409,
  NAME_TAKEN: 409,
  GAME_ALREADY_STARTED: 409,
  NOT_ENOUGH_QUESTIONS: 409,
  QUESTION_CLOSED: 409,
  ALREADY_ANSWERED: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export const DEFAULT_ERROR_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_ERROR: "The request is not valid",
  UNAUTHORIZED: "You need to join the room first",
  NOT_HOST: "Only the host can do that",
  NOT_IN_SHOOTOUT: "Only shootout players can answer",
  NOT_FOUND: "Not found",
  ROOM_NOT_FOUND: "Room not found",
  ROOM_FULL: "This room is full",
  NAME_TAKEN: "That name is already taken in this room",
  GAME_ALREADY_STARTED: "This game has already started",
  NOT_ENOUGH_QUESTIONS: "There are not enough questions for this game",
  QUESTION_CLOSED: "This question is closed",
  ALREADY_ANSWERED: "You have already answered this question",
  RATE_LIMITED: "Too many requests, please slow down",
  INTERNAL_ERROR: "Something went wrong",
};

export type ErrorResponse = { ok: false; code: ErrorCode; message: string };
