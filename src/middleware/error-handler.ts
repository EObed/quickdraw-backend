import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { DEFAULT_ERROR_MESSAGES, ERROR_STATUS, type ErrorResponse } from "../shared/errors.js";
import { AppError } from "../utils/app-error.js";

// Runs when no route matched the URL.
export const notFoundHandler: RequestHandler = () => {
  throw new AppError("notFound");
};

// Express body-parser errors (broken JSON, body too large) carry a `type` and a 4xx `status`.
function isBodyParserError(err: unknown): err is { status: number; type: string } {
  return typeof err === "object" && err !== null && "type" in err && "status" in err;
}

// The last middleware: turns every error into `{ ok: false, code, message }` (guide G18).
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let status: number;
  let body: ErrorResponse;

  if (err instanceof AppError) {
    status = err.status;
    body = { ok: false, code: err.code, message: err.message };
  } else if (err instanceof ZodError) {
    const issue = err.issues[0];
    const message = issue
      ? `${issue.path.join(".") || "body"}: ${issue.message}`
      : DEFAULT_ERROR_MESSAGES.validationError;
    status = ERROR_STATUS.validationError;
    body = { ok: false, code: "validationError", message };
  } else if (isBodyParserError(err) && err.status < 500) {
    // Keeps the parser's own status: 400 for broken JSON, 413 for a body over the limit.
    status = err.status;
    body = { ok: false, code: "badRequest", message: DEFAULT_ERROR_MESSAGES.badRequest };
  } else {
    // Unexpected: log everything, tell the player nothing internal.
    req.log.error({ err }, "unhandled error");
    status = ERROR_STATUS.internalError;
    body = { ok: false, code: "internalError", message: DEFAULT_ERROR_MESSAGES.internalError };
  }

  if (status < 500) req.log.debug({ code: body.code }, body.message);
  res.status(status).json(body);
};
