// Graceful shutdown (decided 2026-12-12). Render stops the old server with SIGTERM on every deploy.
// Instead of dying mid-save, the server stops its timers, closes the sockets (players reconnect to
// the new server by themselves), lets every queued game action finish saving, sends pending error
// reports and closes the database. Anything still cut off is covered by restart recovery (G10).

import { logger } from "./utils/logger.js";

export type ShutdownSteps = {
  // Stops game timers and the cleanup sweep, so nothing new starts.
  stopTimers: () => void;
  // Closes Socket.IO and the HTTP server under it.
  closeSockets: () => Promise<void>;
  // Resolves once every queued game action has finished.
  finishActions: () => Promise<void>;
  // Sends pending error reports.
  flushErrors: () => Promise<void>;
  // Closes the database connections.
  closeDatabase: () => Promise<void>;
  exit: (code: number) => void;
};

// If shutting down takes longer than this, exit anyway (Render waits about 30 seconds).
export const SHUTDOWN_TIMEOUT_MS = 10_000;

// Returns the function to call on SIGTERM or SIGINT. Calling it again does nothing.
export function createShutdown(steps: ShutdownSteps): (signal: string) => Promise<void> {
  let started = false;
  return async (signal) => {
    if (started) return;
    started = true;
    logger.info({ signal }, "shutting down");
    const forced = setTimeout(() => {
      logger.error({ signal }, "shutdown took too long; exiting anyway");
      steps.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forced.unref();

    try {
      steps.stopTimers();
      await steps.closeSockets();
      await steps.finishActions();
      await steps.flushErrors();
      await steps.closeDatabase();
      clearTimeout(forced);
      logger.info("shut down cleanly");
      steps.exit(0);
    } catch (error) {
      clearTimeout(forced);
      logger.error({ err: error }, "shutdown failed");
      steps.exit(1);
    }
  };
}
