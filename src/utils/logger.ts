import { pino } from "pino";
import { env } from "../config/env.js";

const isDev = env.NODE_ENV === "development";

// One shared logger: readable output in development, JSON lines everywhere else.
export const logger = pino({
  level: isDev ? "debug" : "info",
  // Never write tokens to the logs (guide G28).
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", "token", "*.token"],
    censor: "[Redacted]",
  },
  transport: isDev ? { target: "pino-pretty", options: { colorize: true } } : undefined,
});
