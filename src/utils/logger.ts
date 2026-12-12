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

// One shared logger: readable output in development, JSON lines everywhere else.
export const logger = pino({
  // Tests only show warnings and errors, so request logs don't bury the results.
  level: isDev ? "debug" : env.NODE_ENV === "test" ? "warn" : "info",
  redact: LOG_REDACT,
  transport: isDev ? { target: "pino-pretty", options: { colorize: true } } : undefined,
});
