import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../../shared/rooms.js";
import { resetGameData } from "../../test/helpers.js";
import type { QuestionSnapshot } from "../games/game.types.js";
import { createRoom, joinRoom } from "../rooms/rooms.service.js";
import { PrismaGameStore } from "./prisma-game-store.js";

const store = new PrismaGameStore();
const T0 = new Date("2026-12-11T20:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const snapshot: QuestionSnapshot = {
  text: "Question?",
  difficulty: "easy",
  options: [
    { id: "a", text: "One" },
    { id: "b", text: "Two" },
    { id: "c", text: "Three" },
    { id: "d", text: "Four" },
  ],
  correctOptionId: "c",
  explanation: "Because.",
};

// A lobby with Ama (host) and Kofi, made through the real room service.
async function makeLobby() {
  const host = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
  const kofi = await joinRoom(host.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
  const room = await prisma.gameRoom.findUniqueOrThrow({ where: { code: host.roomCode } });
  return { roomId: room.id, roomCode: host.roomCode, amaId: host.playerId, kofiId: kofi.playerId };
}

// Turns the lobby into a running game with 3 main questions and 2 shootout questions, all pending.
async function makeGame() {
  const lobby = await makeLobby();
  await prisma.gameRoom.update({
    where: { id: lobby.roomId },
    data: { status: "inProgress", questionCount: 3, startedAt: T0 },
  });
  const ids: string[] = [];
  for (let position = 1; position <= 5; position++) {
    const isMain = position <= 3;
    const question = await prisma.gameQuestion.create({
      data: {
        roomId: lobby.roomId,
        position,
        phase: isMain ? "main" : "shootout",
        shootoutQuestion: isMain ? null : position - 3,
        snapshot,
      },
    });
    ids.push(question.id);
  }
  return { ...lobby, questionIds: ids };
}

beforeEach(resetGameData);

describe("PrismaGameStore.load", () => {
  it("returns null for a room that doesn't exist", async () => {
    expect(await store.load("00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("rebuilds a lobby: settings, players in join order, no questions", async () => {
    const { roomId, roomCode, amaId, kofiId } = await makeLobby();
    const state = await store.load(roomId);

    expect(state).toMatchObject({
      id: roomId,
      code: roomCode,
      status: "waiting",
      stage: "lobby",
      phase: "main",
      settings: {
        categoryId: null,
        questionCount: 10,
        questionDurationSec: 20,
        revealDurationSec: 4,
        maxPlayers: 12,
      },
      hostPlayerId: amaId,
      questions: [],
      // The column defaults to 0, but no question has been shown in a lobby.
      currentQuestionIndex: -1,
      nextQuestionAt: null,
      endReason: null,
      decidedBy: null,
      stateVersion: 0,
      startedAt: null,
      endedAt: null,
    });
    expect(state!.players).toEqual([
      {
        id: amaId,
        displayName: "Ama",
        joinOrder: 1,
        isHost: true,
        role: "player",
        score: 0,
        status: "active",
        connection: "connected",
        disconnectedAt: null,
        shootoutStatus: "none",
        shootoutPoints: 0,
      },
      expect.objectContaining({ id: kofiId, displayName: "Kofi", joinOrder: 2, isHost: false }),
    ]);
  });

  it("uses lastSeenAt as the time a disconnected player dropped", async () => {
    const { roomId, kofiId } = await makeLobby();
    await prisma.gamePlayer.update({
      where: { id: kofiId },
      data: { connectionStatus: "disconnected", lastSeenAt: at(5_000) },
    });

    const kofi = (await store.load(roomId))!.players[1]!;
    expect(kofi).toMatchObject({
      connection: "disconnected",
      disconnectedAt: T0.getTime() + 5_000,
    });
  });

  it("rebuilds a live question with its snapshot, times and answers", async () => {
    const { roomId, questionIds, kofiId } = await makeGame();
    await prisma.gameQuestion.update({
      where: { id: questionIds[0] },
      data: { status: "active", startedAt: T0, endsAt: at(20_000) },
    });
    await prisma.answerSubmission.create({
      data: {
        gameQuestionId: questionIds[0]!,
        playerId: kofiId,
        selectedOptionId: "a",
        status: "wrong",
        receivedAt: at(3_000),
        responseTimeMs: 3_000,
      },
    });

    const state = (await store.load(roomId))!;
    expect(state).toMatchObject({
      status: "inProgress",
      stage: "question",
      currentQuestionIndex: 0,
    });
    expect(state.questions).toHaveLength(5);
    expect(state.questions[0]).toEqual({
      id: questionIds[0],
      sourceQuestionId: null,
      position: 1,
      phase: "main",
      shootoutQuestion: null,
      status: "active",
      endReason: null,
      snapshot,
      winnerPlayerId: null,
      startedAt: T0.getTime(),
      endsAt: T0.getTime() + 20_000,
      endedAt: null,
      attempts: {
        [kofiId]: {
          optionId: "a",
          correct: false,
          receivedAt: T0.getTime() + 3_000,
          responseTimeMs: 3_000,
        },
      },
    });
    expect(state.questions[3]).toMatchObject({ phase: "shootout", shootoutQuestion: 1 });
  });

  it("works out the stage: a reveal between questions", async () => {
    const { roomId, questionIds, amaId } = await makeGame();
    await prisma.gameQuestion.update({
      where: { id: questionIds[0] },
      data: { status: "answered", endReason: "correctAnswer", winnerPlayerId: amaId },
    });
    await prisma.gameRoom.update({ where: { id: roomId }, data: { nextQuestionAt: at(30_000) } });

    const state = (await store.load(roomId))!;
    expect(state).toMatchObject({ stage: "reveal", nextQuestionAt: T0.getTime() + 30_000 });
    expect(state.questions[0]).toMatchObject({ status: "answered", winnerPlayerId: amaId });
  });

  it("works out the stage: a shootout intro before its first question", async () => {
    const { roomId, questionIds } = await makeGame();
    await prisma.gameQuestion.updateMany({
      where: { id: { in: questionIds.slice(0, 3) } },
      data: { status: "unanswered", endReason: "timeout" },
    });
    await prisma.gameRoom.update({
      where: { id: roomId },
      data: { phase: "shootout", currentQuestionIndex: 2, nextQuestionAt: at(90_000) },
    });

    expect((await store.load(roomId))!.stage).toBe("shootoutIntro");
  });

  it("works out the stage: results once the game has finished", async () => {
    const { roomId } = await makeGame();
    await prisma.gameRoom.update({
      where: { id: roomId },
      data: { status: "finished", endReason: "hostEnded", decidedBy: "score", endedAt: at(60_000) },
    });

    expect(await store.load(roomId)).toMatchObject({
      stage: "results",
      endReason: "hostEnded",
      decidedBy: "score",
      endedAt: T0.getTime() + 60_000,
    });
  });
});
