import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown, SHUTDOWN_TIMEOUT_MS, type ShutdownSteps } from "./shutdown.js";

// Steps that record the order they ran in.
function recordingSteps(overrides: Partial<ShutdownSteps> = {}) {
  const order: string[] = [];
  const steps: ShutdownSteps = {
    stopTimers: () => void order.push("stopTimers"),
    closeSockets: async () => void order.push("closeSockets"),
    finishActions: async () => void order.push("finishActions"),
    flushErrors: async () => void order.push("flushErrors"),
    closeDatabase: async () => void order.push("closeDatabase"),
    exit: vi.fn((code: number) => void order.push(`exit ${code}`)),
    ...overrides,
  };
  return { steps, order };
}

describe("createShutdown", () => {
  afterEach(() => vi.useRealTimers());

  it("stops new work, finishes what's queued, then closes everything and exits 0", async () => {
    const { steps, order } = recordingSteps();

    await createShutdown(steps)("SIGTERM");

    expect(order).toEqual([
      "stopTimers",
      "closeSockets",
      "finishActions",
      "flushErrors",
      "closeDatabase",
      "exit 0",
    ]);
  });

  it("runs only once, however many signals arrive", async () => {
    const { steps, order } = recordingSteps();
    const shutdown = createShutdown(steps);

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(order.filter((step) => step === "exit 0")).toHaveLength(1);
  });

  it("exits 1 if a step fails", async () => {
    const { steps } = recordingSteps({
      closeDatabase: async () => {
        throw new Error("already closed");
      },
    });

    await createShutdown(steps)("SIGTERM");

    expect(steps.exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 anyway if finishing takes too long", async () => {
    vi.useFakeTimers();
    const { steps } = recordingSteps({ finishActions: () => new Promise(() => {}) });

    void createShutdown(steps)("SIGTERM");
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS);

    expect(steps.exit).toHaveBeenCalledWith(1);
  });
});
