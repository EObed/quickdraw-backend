// The cleanup sweep against real PostgreSQL (guide 4.3, G11).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../../shared/rooms.js";
import { resetGameData } from "../../test/helpers.js";
import { LOBBY_IDLE_MS } from "../games/game.engine.js";
import { ENDED_ROOM_KEEP_MS, GameManager } from "../games/game.manager.js";
import { pickRandomQuestions } from "../questions/questions.service.js";
import { createRoom, joinRoom } from "../rooms/rooms.service.js";
import { PrismaGameStore } from "./prisma-game-store.js";

const store = new PrismaGameStore();
let manager: GameManager;

beforeEach(async () => {
  await resetGameData();
  manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });
});
afterEach(() => manager.stop());

// A lobby with Ama (host) and Kofi, last active `idleMs` ago.
async function lobby(idleMs: number) {
  const ama = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
  const kofi = await joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
  const room = await prisma.gameRoom.update({
    where: { code: ama.roomCode },
    data: { lastActivityAt: new Date(Date.now() - idleMs) },
  });
  return { roomId: room.id, amaId: ama.playerId, kofiId: kofi.playerId };
}

// A game Kofi won with one correct answer before Ama ended it, which ended `agoMs` ago.
async function finishedGame(agoMs: number) {
  const { roomId, amaId, kofiId } = await lobby(0);
  await manager.dispatch(roomId, {
    type: "startGame",
    playerId: amaId,
    questions: await pickRandomQuestions({ categoryId: null, limit: 15 }),
  });
  const live = manager.getRoom(roomId)!.questions[0]!;
  await manager.dispatch(roomId, {
    type: "submitAnswer",
    playerId: kofiId,
    questionId: live.id,
    optionId: live.snapshot.correctOptionId,
  });
  await manager.dispatch(roomId, { type: "endGame", playerId: amaId });
  expect(manager.getRoom(roomId)?.status).toBe("finished");
  await prisma.gameRoom.update({
    where: { id: roomId },
    data: { endedAt: new Date(Date.now() - agoMs) },
  });
  return roomId;
}

const roomExists = async (id: string) => (await prisma.gameRoom.count({ where: { id } })) === 1;

describe("the cleanup sweep", () => {
  it("closes lobbies idle for 2 hours and leaves newer ones open", async () => {
    const idle = await lobby(LOBBY_IDLE_MS + 60_000);
    const busy = await lobby(LOBBY_IDLE_MS - 60_000);

    const counts = await manager.cleanup();

    expect(counts.lobbiesClosed).toBe(1);
    const rows = await prisma.gameRoom.findMany({ select: { id: true, status: true } });
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: idle.roomId, status: "closed" },
        { id: busy.roomId, status: "waiting" },
      ]),
    );
  });

  it("saves a closed lobby so it loads back exactly as the manager had it", async () => {
    const { roomId } = await lobby(LOBBY_IDLE_MS + 60_000);

    await manager.dispatch(roomId, { type: "lobbyExpired" });

    expect(manager.getRoom(roomId)).toMatchObject({ status: "closed", stage: "lobby" });
    expect(await store.load(roomId)).toEqual(manager.getRoom(roomId));
  });

  it("deletes finished and closed rooms after 7 days, with their players, questions and answers", async () => {
    const oldGame = await finishedGame(ENDED_ROOM_KEEP_MS + 60_000);
    const newGame = await finishedGame(ENDED_ROOM_KEEP_MS - 60_000);
    const oldLobby = await lobby(0);
    await prisma.gameRoom.update({
      where: { id: oldLobby.roomId },
      data: { status: "closed", endedAt: new Date(Date.now() - ENDED_ROOM_KEEP_MS - 60_000) },
    });
    expect(await prisma.answerSubmission.count()).toBe(2);

    const counts = await manager.cleanup();

    expect(counts.roomsDeleted).toBe(2);
    expect(await roomExists(oldGame)).toBe(false);
    expect(await roomExists(oldLobby.roomId)).toBe(false);
    expect(await roomExists(newGame)).toBe(true);
    // Nothing of the deleted rooms is left behind.
    const left = { where: { roomId: { in: [oldGame, oldLobby.roomId] } } };
    expect(await prisma.gamePlayer.count(left)).toBe(0);
    expect(await prisma.gameQuestion.count(left)).toBe(0);
    expect(await prisma.answerSubmission.count()).toBe(1);
  });

  it("never touches a game in progress, however old", async () => {
    const { roomId, amaId } = await lobby(0);
    await manager.dispatch(roomId, {
      type: "startGame",
      playerId: amaId,
      questions: await pickRandomQuestions({ categoryId: null, limit: 15 }),
    });
    await prisma.gameRoom.update({
      where: { id: roomId },
      data: { lastActivityAt: new Date(Date.now() - 30 * 24 * 60 * 60_000) },
    });

    await manager.cleanup();

    expect(await prisma.gameRoom.findUnique({ where: { id: roomId } })).toMatchObject({
      status: "inProgress",
    });
  });
});
