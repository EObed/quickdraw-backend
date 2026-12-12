// Sends one test error to Sentry through the app's own logging, to check the DSN works:
// `pnpm sentry:test`. Needs SENTRY_DSN (in .env or the environment). Done when the error shows up
// in the Sentry project (guide Phase 7).

import * as Sentry from "@sentry/node";
import { startErrorTracking } from "../instrument.js";
import { logger } from "../utils/logger.js";

if (!startErrorTracking()) {
  console.error("✗ SENTRY_DSN is not set, so nothing can be sent.");
  process.exit(1);
}

logger.error({ err: new Error("QuickDraw test error"), event: "sentry:test" }, "sentry test");
const eventId = Sentry.lastEventId();
// flush() only says the SDK has finished trying, not that Sentry received it: only Sentry can confirm.
await Sentry.flush(10_000);
console.log("");
console.log(`Test error handed to Sentry (event id ${eventId}).`);
console.log('Check your Sentry project\'s Issues for "QuickDraw test error" within a minute.');
console.log("If it doesn't appear, the DSN is wrong or Sentry can't be reached from here.");
