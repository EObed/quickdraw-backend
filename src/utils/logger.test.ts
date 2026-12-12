import { afterEach, describe, expect, it, vi } from "vitest";
import { startErrorTracking } from "../instrument.js";
import { logger, setErrorReporter } from "./logger.js";

describe("error reporting through the logger (G28)", () => {
  afterEach(() => setErrorReporter(null));

  it("reports a logged error with only the allowed ids, never tokens or headers", () => {
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const err = new Error("database unreachable");

    logger.error(
      {
        err,
        roomId: "room-1",
        playerId: "player-1",
        event: "answer:submit",
        token: "a-secret-token",
        req: { headers: { authorization: "Bearer a-secret-token" } },
      },
      "game action failed",
    );

    expect(reporter).toHaveBeenCalledOnce();
    expect(reporter).toHaveBeenCalledWith(err, {
      message: "game action failed",
      tags: { roomId: "room-1", playerId: "player-1", event: "answer:submit" },
    });
    expect(JSON.stringify(reporter.mock.calls)).not.toContain("a-secret-token");
  });

  it("reports an error logged on its own", () => {
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const err = new Error("boom");

    logger.error(err);

    expect(reporter).toHaveBeenCalledWith(err, { message: undefined, tags: {} });
  });

  it("doesn't report warnings, or errors logged without an error object", () => {
    const reporter = vi.fn();
    setErrorReporter(reporter);

    logger.warn({ err: new Error("only a warning") }, "careful");
    logger.error({ roomId: "room-1" }, "something odd, but no error object");

    expect(reporter).not.toHaveBeenCalled();
  });

  it("keeps logging even if the reporter itself fails", () => {
    setErrorReporter(() => {
      throw new Error("Sentry is down");
    });
    expect(() => logger.error({ err: new Error("boom") }, "still logged")).not.toThrow();
  });

  it("stays off without SENTRY_DSN", () => {
    expect(startErrorTracking()).toBe(false);
  });
});
