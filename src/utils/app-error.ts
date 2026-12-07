import { DEFAULT_ERROR_MESSAGES, ERROR_STATUS, type ErrorCode } from "../shared/errors.js";

// Throw this from any route or service: `throw new AppError("ROOM_FULL")`.
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message = DEFAULT_ERROR_MESSAGES[code]) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}
