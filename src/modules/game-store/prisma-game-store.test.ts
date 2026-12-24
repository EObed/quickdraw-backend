import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../../shared/rooms.js";
import { resetGameData } from "../../test/helpers.js";
import { GameManager } from "../games/game.manager.js";
import type { QuestionSnapshot } from "../games/game.types.js";
import { pickRandomQuestions } from "../questions/questions.service.js";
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
    data: { status: "inProgress", questionCount: 3, currentQuestionIndex: 0, startedAt: T0 },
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
      // Kofi joining was a live change.
      stateVersion: 1,
      gameNumber: 1,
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
        wins: 0,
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

describe("PrismaGameStore.save, through the GameManager", () => {
  // The manager's clock, moved by hand so timers can be fired on cue without waiting.
  let now = T0.getTime();
  let manager: GameManager;

  beforeEach(() => {
    now = T0.getTime();
    manager = new GameManager({
      store,
      deliver: () => undefined,
      allowSoloStart: false,
      now: () => now,
    });
  });
  afterEach(() => manager.stop());

  // The room as the database has it must equal the manager's copy in memory.
  const expectSavedMatchesMemory = async (roomId: string) =>
    expect(await store.load(roomId)).toEqual(manager.getRoom(roomId));

  // A lobby with Ama (host), Kofi and Esi, then a started game from real bank questions.
  async function startedGame() {
    const lobby = await makeLobby();
    const esi = await joinRoom(lobby.roomCode, joinRoomBodySchema.parse({ displayName: "Esi" }));
    await manager.dispatch(lobby.roomId, {
      type: "playerJoined",
      player: { id: esi.playerId, displayName: "Esi", joinOrder: 3 },
    });
    const questions = await pickRandomQuestions({ categoryId: null, limit: 15 });
    const started = await manager.dispatch(lobby.roomId, {
      type: "startGame",
      playerId: lobby.amaId,
      questions,
    });
    expect(started.ok).toBe(true);
    return { ...lobby, esiId: esi.playerId };
  }

  const liveQuestion = (roomId: string) => {
    const state = manager.getRoom(roomId)!;
    return state.questions[state.currentQuestionIndex]!;
  };
  const answer = (roomId: string, playerId: string, correct: boolean) => {
    const live = liveQuestion(roomId);
    const optionId = correct
      ? live.snapshot.correctOptionId
      : live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
    return manager.dispatch(roomId, {
      type: "submitAnswer",
      playerId,
      questionId: live.id,
      optionId,
    });
  };

  it("keeps the database in step with memory through a whole game", async () => {
    const { roomId, amaId, kofiId, esiId } = await startedGame();
    await expectSavedMatchesMemory(roomId);

    // A wrong answer, then the winning one.
    now += 2_000;
    await answer(roomId, kofiId, false);
    await expectSavedMatchesMemory(roomId);
    now += 1_000;
    expect((await answer(roomId, esiId, true)).ok).toBe(true);
    await expectSavedMatchesMemory(roomId);

    // The reveal ends: question 2 goes live.
    now = manager.getRoom(roomId)!.nextQuestionAt!;
    await manager.dispatch(roomId, {
      type: "timerFired",
      timer: { slot: "progress", kind: "revealOver" },
    });
    expect(manager.getRoom(roomId)!.currentQuestionIndex).toBe(1);
    await expectSavedMatchesMemory(roomId);

    // Kofi drops and comes back; Ama drops and stays away.
    now += 1_000;
    await manager.dispatch(roomId, { type: "playerDisconnected", playerId: kofiId });
    await expectSavedMatchesMemory(roomId);
    now += 1_000;
    await manager.dispatch(roomId, { type: "playerReconnected", playerId: kofiId });
    await expectSavedMatchesMemory(roomId);
    await manager.dispatch(roomId, { type: "playerDisconnected", playerId: amaId });
    await expectSavedMatchesMemory(roomId);

    // Ama ends the game: Esi wins with 1.
    now += 1_000;
    await manager.dispatch(roomId, { type: "endGame", playerId: amaId });
    expect(manager.getRoom(roomId)).toMatchObject({ status: "finished", endReason: "hostEnded" });
    await expectSavedMatchesMemory(roomId);

    const esiRow = await prisma.gamePlayer.findUniqueOrThrow({ where: { id: esiId } });
    expect(esiRow.score).toBe(1);
    expect(await prisma.answerSubmission.count({ where: { gameQuestion: { roomId } } })).toBe(2);
  });

  it("saves a rematch: the last game's questions and leavers go, wins and new settings stay", async () => {
    const { roomId, amaId, kofiId, esiId } = await startedGame();
    now += 1_000;
    await answer(roomId, esiId, true);
    await manager.dispatch(roomId, { type: "leave", playerId: kofiId });
    await manager.dispatch(roomId, { type: "endGame", playerId: amaId });

    now += 10_000;
    const result = await manager.rematch(roomId, amaId, { questionCount: 15 }, async () => {});
    expect(result.ok).toBe(true);
    await expectSavedMatchesMemory(roomId);

    expect(await prisma.gameQuestion.count({ where: { roomId } })).toBe(0);
    expect(await prisma.gamePlayer.findUnique({ where: { id: kofiId } })).toBeNull();
    const esiRow = await prisma.gamePlayer.findUniqueOrThrow({ where: { id: esiId } });
    expect(esiRow).toMatchObject({ score: 0, wins: 1 });
    const room = await prisma.gameRoom.findUniqueOrThrow({ where: { id: roomId } });
    expect(room).toMatchObject({ status: "waiting", gameNumber: 2, questionCount: 15 });

    // The next game starts in the same room, with new questions in positions 1, 2, 3 …
    const questions = await pickRandomQuestions({ categoryId: null, limit: 20 });
    const started = await manager.dispatch(roomId, {
      type: "startGame",
      playerId: amaId,
      questions,
    });
    expect(started.ok).toBe(true);
    await expectSavedMatchesMemory(roomId);
  });

  it("removes a player who leaves the lobby and saves the new host", async () => {
    const { roomId, amaId, kofiId } = await makeLobby();
    await manager.dispatch(roomId, { type: "leave", playerId: amaId });

    expect(await prisma.gamePlayer.findUnique({ where: { id: amaId } })).toBeNull();
    const room = await prisma.gameRoom.findUniqueOrThrow({ where: { id: roomId } });
    expect(room.hostPlayerId).toBe(kofiId);
    await expectSavedMatchesMemory(roomId);
  });

  it("refuses to close a question the database says is already closed (G8)", async () => {
    const { roomId, esiId } = await startedGame();
    const live = liveQuestion(roomId);
    // Something else (say, a second server) closed the question first.
    await prisma.gameQuestion.update({ where: { id: live.id }, data: { status: "unanswered" } });

    now += 1_000;
    expect(await answer(roomId, esiId, true)).toEqual({ ok: false, code: "questionClosed" });

    // Nothing from the refused action was written: no point, no answer.
    expect((await prisma.gamePlayer.findUniqueOrThrow({ where: { id: esiId } })).score).toBe(0);
    expect(await prisma.answerSubmission.count({ where: { gameQuestionId: live.id } })).toBe(0);
    // The manager dropped its copy and will load the database's version next time.
    expect(manager.getRoom(roomId)).toBeUndefined();
  });

  it("turns a second answer from the same player into alreadyAnswered (G9)", async () => {
    const { roomId, kofiId } = await startedGame();
    const live = liveQuestion(roomId);
    // An answer the manager doesn't know about is already stored.
    await prisma.answerSubmission.create({
      data: {
        gameQuestionId: live.id,
        playerId: kofiId,
        selectedOptionId: "a",
        status: "wrong",
        responseTimeMs: 500,
      },
    });

    now += 1_000;
    expect(await answer(roomId, kofiId, true)).toEqual({ ok: false, code: "alreadyAnswered" });
    expect((await prisma.gamePlayer.findUniqueOrThrow({ where: { id: kofiId } })).score).toBe(0);
  });
});
