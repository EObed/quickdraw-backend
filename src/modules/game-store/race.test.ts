// Race tests against real PostgreSQL (guide 4.2, G8, G9). Each scenario runs RUNS times with a fresh
// room, because a broken guard may only fail some of the time.

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../db/prisma.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../../shared/rooms.js";
import { resetGameData } from "../../test/helpers.js";
import { AppError } from "../../utils/app-error.js";
import { ANSWER_GRACE_MS, questionDeadlinePassed, submitAnswer } from "../games/game.engine.js";
import { GameManager } from "../games/game.manager.js";
import type { EngineContext } from "../games/game.types.js";
import type { GameManagerOptions } from "../games/game.manager.js";

type Delivered = Parameters<GameManagerOptions["deliver"]>[1];
import { pickRandomQuestions } from "../questions/questions.service.js";
import { createRoom, joinRoom } from "../rooms/rooms.service.js";
import { liveGames } from "./live-games.js";
import { PrismaGameStore } from "./prisma-game-store.js";

const RUNS = 50;
const PLAYERS = 20;
// 50 runs of real database work need longer than Vitest's 5-second default.
const TIMEOUT_MS = 120_000;

const store = new PrismaGameStore();
let now = Date.now();
let delivered: Delivered[] = [];
let manager: GameManager;

beforeEach(async () => {
  await resetGameData();
  now = Date.now();
  delivered = [];
  manager = new GameManager({
    store,
    deliver: (_roomId, message) => delivered.push(message),
    allowSoloStart: false,
    now: () => now,
  });
});
afterEach(() => manager.stop());

// A started game with PLAYERS players (the host plus extras added straight to the database: rooms
// normally hold 12, but the guide asks for 20 at once) and its first question live.
async function startedGame() {
  const host = await createRoom(createRoomBodySchema.parse({ displayName: "Host" }));
  const room = await prisma.gameRoom.findUniqueOrThrow({ where: { code: host.roomCode } });
  await prisma.gamePlayer.createMany({
    data: Array.from({ length: PLAYERS - 1 }, (_, i) => ({
      roomId: room.id,
      displayName: `Player ${i + 2}`,
      normalizedName: `player ${i + 2}`,
      tokenHash: randomUUID(),
      joinOrder: i + 2,
    })),
  });
  const started = await manager.dispatch(room.id, {
    type: "startGame",
    playerId: host.playerId,
    questions: await pickRandomQuestions({ categoryId: null, limit: 15 }),
  });
  expect(started.ok).toBe(true);
  const state = manager.getRoom(room.id)!;
  return { roomId: room.id, state, live: state.questions[0]! };
}

const contextAt = (time: number): EngineContext => ({
  now: time,
  random: Math.random,
  newId: randomUUID,
  allowSoloStart: false,
});

// What the database says about the first question after a race.
async function stored(roomId: string, questionId: string) {
  const [question, players, answers] = await Promise.all([
    prisma.gameQuestion.findUniqueOrThrow({ where: { id: questionId } }),
    prisma.gamePlayer.findMany({ where: { roomId } }),
    prisma.answerSubmission.count({ where: { gameQuestionId: questionId } }),
  ]);
  const totalScore = players.reduce((sum, p) => sum + p.score, 0);
  return { question, players, answers, totalScore };
}

describe("20 correct answers at the same moment", () => {
  it(
    "through the manager: exactly one winner, whose score goes up by 1",
    async () => {
      for (let run = 0; run < RUNS; run++) {
        const { roomId, state, live } = await startedGame();
        now = live.startedAt! + 1_000;

        // All 20 at once: the room queue lines them up (G8).
        const results = await Promise.all(
          state.players.map((p) =>
            manager.dispatch(roomId, {
              type: "submitAnswer",
              playerId: p.id,
              questionId: live.id,
              optionId: live.snapshot.correctOptionId,
            }),
          ),
        );

        const winners = results.filter((r) => r.ok);
        expect(winners).toHaveLength(1);
        expect(results.filter((r) => !r.ok && r.code === "questionClosed")).toHaveLength(
          PLAYERS - 1,
        );

        const db = await stored(roomId, live.id);
        expect(db.question.status).toBe("answered");
        expect(db.totalScore).toBe(1);
        expect(db.players.find((p) => p.score === 1)?.id).toBe(db.question.winnerPlayerId);
        expect(db.answers).toBe(1);
        manager.stop();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "straight at the database, with no queue: the claim lets exactly one through",
    async () => {
      for (let run = 0; run < RUNS; run++) {
        const { roomId, state, live } = await startedGame();
        manager.stop();

        // Each player's own "I won" version of the room, all built from the same starting state, as
        // 20 separate servers would.
        const afters = state.players.map((p) => {
          const result = submitAnswer(
            state,
            { playerId: p.id, questionId: live.id, optionId: live.snapshot.correctOptionId },
            contextAt(live.startedAt! + 1_000),
          );
          if (!result.ok) throw new Error(result.code);
          return result.state;
        });

        const saves = await Promise.allSettled(afters.map((after) => store.save(state, after)));

        expect(saves.filter((s) => s.status === "fulfilled")).toHaveLength(1);
        const refused = saves.filter((s) => s.status === "rejected");
        expect(refused).toHaveLength(PLAYERS - 1);
        for (const r of refused) {
          expect((r as PromiseRejectedResult).reason).toBeInstanceOf(AppError);
          expect((r as PromiseRejectedResult).reason.code).toBe("questionClosed");
        }

        const db = await stored(roomId, live.id);
        expect(db.question.status).toBe("answered");
        expect(db.totalScore).toBe(1);
        expect(db.players.find((p) => p.score === 1)?.id).toBe(db.question.winnerPlayerId);
        // The refused saves wrote nothing, not even their answer.
        expect(db.answers).toBe(1);
      }
    },
    TIMEOUT_MS,
  );
});

describe("a correct answer at the exact moment the time runs out", () => {
  it(
    "through the manager: whichever is processed first wins, the other changes nothing",
    async () => {
      for (let run = 0; run < RUNS; run++) {
        const { roomId, state, live } = await startedGame();
        delivered = [];
        // The last moment an answer still counts (G9).
        now = live.endsAt! + ANSWER_GRACE_MS;
        const answer = () =>
          manager.dispatch(roomId, {
            type: "submitAnswer",
            playerId: state.players[1]!.id,
            questionId: live.id,
            optionId: live.snapshot.correctOptionId,
          });
        const deadline = () =>
          manager.dispatch(roomId, {
            type: "timerFired",
            timer: { slot: "progress", kind: "questionDeadline", questionId: live.id },
          });

        // Alternate which one arrives first.
        const answerFirst = run % 2 === 0;
        const [first, second] = answerFirst
          ? await Promise.all([answer(), deadline()])
          : await Promise.all([deadline(), answer()]);

        expect(first.ok).toBe(true);
        if (answerFirst) {
          // The timer found the question already closed: a no-op.
          expect(second).toMatchObject({ ok: true, effects: [] });
        } else {
          expect(second).toEqual({ ok: false, code: "questionClosed" });
        }
        // Exactly one close, one way or the other.
        expect(delivered.filter((m) => "event" in m && m.event === "question:closed")).toHaveLength(
          1,
        );

        const db = await stored(roomId, live.id);
        expect(db.question.endReason).toBe(answerFirst ? "correctAnswer" : "timeout");
        expect(db.totalScore).toBe(answerFirst ? 1 : 0);
        expect(await store.load(roomId)).toEqual(manager.getRoom(roomId));
        manager.stop();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "straight at the database: the answer and the timeout can't both close the question",
    async () => {
      for (let run = 0; run < RUNS; run++) {
        const { roomId, state, live } = await startedGame();
        manager.stop();
        const at = contextAt(live.endsAt! + ANSWER_GRACE_MS);

        const answered = submitAnswer(
          state,
          {
            playerId: state.players[1]!.id,
            questionId: live.id,
            optionId: live.snapshot.correctOptionId,
          },
          at,
        );
        const timedOut = questionDeadlinePassed(state, { questionId: live.id }, at);
        if (!answered.ok || !timedOut.ok) throw new Error("engine refused");

        const saves = await Promise.allSettled([
          store.save(state, answered.state),
          store.save(state, timedOut.state),
        ]);
        expect(saves.filter((s) => s.status === "fulfilled")).toHaveLength(1);

        const db = await stored(roomId, live.id);
        const answerWon = saves[0]!.status === "fulfilled";
        expect(db.question.endReason).toBe(answerWon ? "correctAnswer" : "timeout");
        expect(db.totalScore).toBe(answerWon ? 1 : 0);
        expect(db.answers).toBe(answerWon ? 1 : 0);
      }
    },
    TIMEOUT_MS,
  );
});

describe("a player joining at the moment the host starts", () => {
  it(
    "either joins the game or is refused, and memory and the database always agree",
    async () => {
      const outcomes = new Set<string>();
      for (let run = 0; run < RUNS; run++) {
        await resetGameData();
        const ama = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
        await joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
        const { id: roomId } = await prisma.gameRoom.findUniqueOrThrow({
          where: { code: ama.roomCode },
        });
        const questions = await pickRandomQuestions({ categoryId: null, limit: 15 });
        const start = () =>
          liveGames.dispatch(roomId, { type: "startGame", playerId: ama.playerId, questions });
        const join = () => joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Esi" }));

        // Even runs send both at once (the start gets into the queue first, because the join looks
        // the room up before queueing). Odd runs give the join a 10 ms head start, so it gets in first.
        const joining = join();
        if (run % 2 === 1) await new Promise((resolve) => setTimeout(resolve, 10));
        const [joined, started] = await Promise.allSettled([joining, start()]);

        expect(started).toMatchObject({ status: "fulfilled", value: { ok: true } });
        const live = liveGames.getRoom(roomId)!;
        const rows = await prisma.gamePlayer.findMany({ where: { roomId } });
        // Nobody is in the database without being in the live game, or the other way round.
        expect(rows.map((r) => r.id).sort()).toEqual(live.players.map((p) => p.id).sort());
        if (joined.status === "fulfilled") {
          expect(live.players).toHaveLength(3);
          outcomes.add("joined");
        } else {
          expect(joined.reason).toMatchObject({ code: "gameAlreadyStarted" });
          expect(live.players).toHaveLength(2);
          outcomes.add("refused");
        }
      }
      // Both orders really happened.
      expect([...outcomes].sort()).toEqual(["joined", "refused"]);
    },
    TIMEOUT_MS,
  );
});
