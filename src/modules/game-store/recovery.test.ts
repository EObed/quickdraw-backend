// Restart recovery against real PostgreSQL (guide 4.3, G10). Each test plays part of a game, drops the
// GameManager as a crash would, then starts a new one on the same database and checks the game
// carries on.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomBodySchema, joinRoomBodySchema } from "../../shared/rooms.js";
import { resetGameData } from "../../test/helpers.js";
import { prisma } from "../../db/prisma.js";
import { ANSWER_GRACE_MS, RESTART_IDLE_MS } from "../games/game.engine.js";
import { GameManager } from "../games/game.manager.js";
import { pickRandomQuestions } from "../questions/questions.service.js";
import { createRoom, joinRoom } from "../rooms/rooms.service.js";
import { PrismaGameStore } from "./prisma-game-store.js";

const store = new PrismaGameStore();
let now = Date.now();
const managers: GameManager[] = [];

// A GameManager on the real database whose clock the test sets. A timer that is already due fires
// straight away, so the test moves time forward instead of waiting.
function newManager() {
  const manager = new GameManager({
    store,
    deliver: () => {},
    allowSoloStart: false,
    now: () => now,
  });
  managers.push(manager);
  return manager;
}

beforeEach(async () => {
  await resetGameData();
  now = Date.now();
});
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
});

// Ama (host) and Kofi start a game; its first question is live. The first manager is then dropped.
async function startedGame() {
  const ama = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
  const kofi = await joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
  const { id: roomId } = await prisma.gameRoom.findUniqueOrThrow({ where: { code: ama.roomCode } });
  const first = newManager();
  const started = await first.dispatch(roomId, {
    type: "startGame",
    playerId: ama.playerId,
    questions: await pickRandomQuestions({ categoryId: null, limit: 15 }),
  });
  expect(started.ok).toBe(true);
  return { roomId, amaId: ama.playerId, kofiId: kofi.playerId, first };
}

// Kofi answers the live question correctly.
async function kofiAnswers(manager: GameManager, roomId: string, kofiId: string) {
  const room = manager.getRoom(roomId)!;
  const live = room.questions[room.currentQuestionIndex]!;
  now = live.startedAt! + 1_000;
  return manager.dispatch(roomId, {
    type: "submitAnswer",
    playerId: kofiId,
    questionId: live.id,
    optionId: live.snapshot.correctOptionId,
  });
}

// The server stops: the old manager's timers die with it, and a new one recovers from the database.
async function restart(old: GameManager) {
  old.stop();
  const manager = newManager();
  const counts = await manager.recover();
  return { manager, counts };
}

describe("stopping the server mid-game", () => {
  it("mid-question: the question stays live and answers still count", async () => {
    const { roomId, kofiId, first } = await startedGame();
    now += 5_000;

    const { manager, counts } = await restart(first);

    expect(counts).toEqual({ resumed: 1, finished: 0 });
    const room = manager.getRoom(roomId)!;
    expect(room.stage).toBe("question");
    expect(room.players.every((p) => p.connection === "disconnected")).toBe(true);
    expect(await store.load(roomId)).toEqual(room);

    // Kofi's browser reconnects and he answers.
    await manager.dispatch(roomId, { type: "playerReconnected", playerId: kofiId });
    await expect(kofiAnswers(manager, roomId, kofiId)).resolves.toMatchObject({ ok: true });
    expect(manager.getRoom(roomId)?.questions[0]).toMatchObject({
      status: "answered",
      winnerPlayerId: kofiId,
    });
  });

  it("mid-question with its time run out: it closes as a timeout and the game moves on", async () => {
    const { roomId, first } = await startedGame();
    const live = first.getRoom(roomId)!.questions[0]!;
    now = live.endsAt! + ANSWER_GRACE_MS + 30_000;

    const { manager } = await restart(first);

    await vi.waitFor(() => expect(manager.getRoom(roomId)?.stage).toBe("reveal"));
    expect(manager.getRoom(roomId)?.questions[0]).toMatchObject({
      status: "unanswered",
      endReason: "timeout",
    });
    expect(await store.load(roomId)).toEqual(manager.getRoom(roomId));
  });

  it("mid-reveal: the next question comes when the reveal ends", async () => {
    const { roomId, kofiId, first } = await startedGame();
    await kofiAnswers(first, roomId, kofiId);
    const reveal = first.getRoom(roomId)!;
    expect(reveal.stage).toBe("reveal");

    // The server is back 200 ms before the reveal ends: a real timer is set for the rest of it.
    now = reveal.nextQuestionAt! - 200;
    const { manager } = await restart(first);
    expect(manager.getRoom(roomId)?.stage).toBe("reveal");

    now = reveal.nextQuestionAt!;
    await vi.waitFor(
      () =>
        expect(manager.getRoom(roomId)).toMatchObject({
          stage: "question",
          currentQuestionIndex: 1,
        }),
      { timeout: 2_000 },
    );
    const kofi = manager.getRoom(roomId)!.players.find((p) => p.id === kofiId)!;
    expect(kofi.score).toBe(1);
    expect(await store.load(roomId)).toEqual(manager.getRoom(roomId));
  });

  it("mid-shootout: the intro ends and the first shootout question goes live", async () => {
    const { roomId, amaId, first } = await startedGame();
    // The host ends the game on 0–0, so Ama and Kofi go to a shootout.
    await first.dispatch(roomId, { type: "endGame", playerId: amaId });
    const intro = first.getRoom(roomId)!;
    expect(intro.stage).toBe("shootoutIntro");

    now = intro.nextQuestionAt! + 1_000;
    const { manager } = await restart(first);

    await vi.waitFor(() => expect(manager.getRoom(roomId)?.stage).toBe("question"));
    const room = manager.getRoom(roomId)!;
    expect(room.questions[room.currentQuestionIndex]).toMatchObject({
      phase: "shootout",
      shootoutQuestion: 1,
      status: "active",
    });
    expect(await store.load(roomId)).toEqual(room);
  });

  it("after more than 10 minutes idle: the game finishes as serverRestart", async () => {
    const { roomId, first } = await startedGame();
    now = first.getRoom(roomId)!.lastActivityAt + RESTART_IDLE_MS + 1;

    const { counts } = await restart(first);

    expect(counts).toEqual({ resumed: 0, finished: 1 });
    const row = await prisma.gameRoom.findUniqueOrThrow({ where: { id: roomId } });
    expect(row).toMatchObject({
      status: "finished",
      endReason: "serverRestart",
      decidedBy: "shared",
    });
  });
});
