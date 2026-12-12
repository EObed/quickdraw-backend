// Error tracking with Sentry (G28). Runs first in server.ts. Without SENTRY_DSN nothing is sent and
// errors are only logged (decided 2026-12-12).

import * as Sentry from "@sentry/node";
import { env } from "./config/env.js";
import { setErrorReporter } from "./utils/logger.js";

// Starts Sentry if a DSN is set. Returns whether it did.
export function startErrorTracking(): boolean {
  if (!env.SENTRY_DSN) return false;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    // Collect nothing about requests or users: no headers (the proxy secret and tokens travel in
    // headers), cookies, bodies, query strings or user details. Errors only carry the ids we log.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    // Errors only; no performance tracing on the free tier.
    tracesSampleRate: 0,
  });
  // Every error the app logs goes to Sentry too, with the ids logged alongside it.
  setErrorReporter((error, { message, tags }) => {
    Sentry.captureException(error, { tags, extra: { message } });
  });
  return true;
}

// Sends any error reports still waiting, e.g. before the server stops. Does nothing without Sentry.
export async function flushErrorTracking(timeoutMs = 2_000): Promise<void> {
  if (env.SENTRY_DSN) await Sentry.close(timeoutMs);
}
