import { pino } from "pino";
import { env } from "../config/env.js";

const isDev = env.NODE_ENV === "development";

// Never write tokens, socket tickets or the proxy secret to the logs (guide G28). Exported so a test
// can check these exact settings.
export const LOG_REDACT = {
  paths: [
    "req.headers.authorization",
    "req.headers.cookie",
    'req.headers["x-quickdraw-proxy-secret"]',
    "token",
    "*.token",
    "ticket",
    "*.ticket",
  ],
  censor: "[Redacted]",
};

// Error tracking (G28). Every error logged with an `err` is also handed to the reporter, which
// src/instrument.ts sets to Sentry when SENTRY_DSN is set. Only these fields go with it: ids, never
// request headers, tokens or tickets.
export type ErrorReporter = (
  error: unknown,
  details: { message: string | undefined; tags: Record<string, string> },
) => void;
const REPORTED_FIELDS = ["roomId", "playerId", "event", "action", "timer", "socketId"] as const;
let reporter: ErrorReporter | null = null;

export function setErrorReporter(next: ErrorReporter | null): void {
  reporter = next;
}

function report(args: unknown[]): void {
  const [first, second] = args;
  const fields =
    typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
  const error = first instanceof Error ? first : fields.err;
  if (!reporter || !error) return;
  const tags: Record<string, string> = {};
  for (const field of REPORTED_FIELDS) {
    if (typeof fields[field] === "string") tags[field] = fields[field];
  }
  try {
    reporter(error, { message: typeof second === "string" ? second : undefined, tags });
  } catch {
    // Reporting must never break logging.
  }
}

// One shared logger: readable output in development, JSON lines everywhere else.
export const logger = pino({
  // Tests only show warnings and errors, so request logs don't bury the results.
  level: isDev ? "debug" : env.NODE_ENV === "test" ? "warn" : "info",
  redact: LOG_REDACT,
  hooks: {
    // Errors (and worse) are reported as well as logged.
    logMethod(args, method, level) {
      if (level >= pino.levels.values.error!) report(args);
      return method.apply(this, args);
    },
  },
  transport: isDev ? { target: "pino-pretty", options: { colorize: true } } : undefined,
});
