// The bot game against a real in-process server (guide 5.5 "Done when"). The room is shortened to
// 2 quick questions so each game takes seconds; `pnpm bots` plays with the real settings.

import { describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import { TEST_ENV } from "../../test/test-env.js";
import { useSocketServer } from "../../test/socket-helpers.js";
import { runBotGame } from "./bot-game.js";

const server = useSocketServer({ rest: true });

// 2 main questions of 3 seconds with no wait between them.
const shortGame = (roomCode: string) =>
  prisma.gameRoom
    .update({
      where: { code: roomCode },
      data: { questionCount: 2, questionDurationSec: 3, revealDurationSec: 0 },
    })
    .then(() => undefined);

const play = (tie: boolean) =>
  runBotGame({
    url: server.url,
    bots: 4,
    tie,
    proxySecret: TEST_ENV.FRONTEND_PROXY_SECRET,
    prepareRoom: shortGame,
    thinkMs: [20, 150],
    timeoutMs: 40_000,
  });

describe("runBotGame", () => {
  it("plays a 4-bot game to game:finished", async () => {
    const result = await play(false);

    expect(result.finished.endReason).toBe("completed");
    expect(result.finished.standings).toHaveLength(4);
    expect(result.finished.winnerIds.length).toBeGreaterThanOrEqual(1);
    expect(result.answersSent).toBeGreaterThan(0);
    const room = await prisma.gameRoom.findUniqueOrThrow({ where: { code: result.roomCode } });
    expect(room.status).toBe("finished");
  }, 45_000);

  it("runs a shootout after a scripted 0–0 tie", async () => {
    const result = await play(true);

    expect(result.shootout?.contenderIds).toHaveLength(4);
    expect(result.finished).toMatchObject({ endReason: "hostEnded" });
    expect(["shootout", "shared"]).toContain(result.finished.decidedBy);
    expect(result.finished.shootout?.questionsPlayed).toBeGreaterThanOrEqual(1);
  }, 45_000);
});
