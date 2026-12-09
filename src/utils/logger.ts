import { pino } from "pino";
import { env } from "../config/env.js";

const isDev = env.NODE_ENV === "development";

// One shared logger: readable output in development, JSON lines everywhere else.
export const logger = pino({
  // Tests only show warnings and errors, so request logs don't bury the results.
  level: isDev ? "debug" : env.NODE_ENV === "test" ? "warn" : "info",
  // Never write tokens or the proxy secret to the logs (guide G28).
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      'req.headers["x-quickdraw-proxy-secret"]',
      "token",
      "*.token",
    ],
    censor: "[Redacted]",
  },
  transport: isDev ? { target: "pino-pretty", options: { colorize: true } } : undefined,
});
