// A socket handler that fails unexpectedly must not take the server down (security review, 7c).
// Socket.IO doesn't catch failed async handlers and Node exits on them, so each handler is guarded.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GameManager } from "../modules/games/game.manager.js";
import { useSocketServer } from "../test/socket-helpers.js";
import { logger } from "../utils/logger.js";

// A GameManager with a bug: every action throws.
const broken = () => {
  const fail = () => Promise.reject(new Error("a bug in the game code"));
  return { dispatch: fail, start: fail, getRoom: () => undefined } as unknown as GameManager;
};

const server = useSocketServer({ games: broken });

// Every failure here is logged on purpose (closing the server fails too); keep the output quiet.
let logged: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterAll(() => logged.mockRestore());

describe("a socket handler that fails unexpectedly", () => {
  it("replies internalError to that player, logs it, and keeps the server and socket up", async () => {
    const { ama } = await server.lobby();
    const client = await server.connect({ ticket: server.ticketFor(ama) });

    for (const event of ["room:join", "game:start", "game:end", "room:leave"]) {
      await expect(client.emitWithAck(event)).resolves.toMatchObject({
        ok: false,
        code: "internalError",
      });
    }
    await expect(
      client.emitWithAck("answer:submit", {
        questionId: "8b0f6c2e-5d1a-4b7e-9c3d-2a1f0e9d8c7b",
        optionId: "a",
      }),
    ).resolves.toMatchObject({ ok: false, code: "internalError" });

    expect(client.connected).toBe(true);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ event: "room:join", playerId: ama.playerId }),
      "socket handler failed",
    );
  });
});
