// The GameStore backed by PostgreSQL through Prisma (G8, G10). It turns database rows into the
// engine's RoomState and back, so the engine and the GameManager never touch the database.

import { prisma } from "../../db/prisma.js";
import { Prisma } from "../../generated/prisma/client.js";
import { AppError } from "../../utils/app-error.js";
import type { GameStore } from "../games/game.store.js";
import type {
  GameQuestionState,
  OptionId,
  PlayerState,
  QuestionSnapshot,
  RoomState,
  Stage,
} from "../games/game.types.js";

// Everything load() reads for one room.
const roomWithEverything = {
  players: { orderBy: { joinOrder: "asc" } },
  questions: { orderBy: { position: "asc" }, include: { submissions: true } },
} satisfies Prisma.GameRoomInclude;

export type RoomRow = Prisma.GameRoomGetPayload<{ include: typeof roomWithEverything }>;

export class PrismaGameStore implements GameStore {
  async load(roomId: string): Promise<RoomState | null> {
    const row = await prisma.gameRoom.findUnique({
      where: { id: roomId },
      include: roomWithEverything,
    });
    return row ? toRoomState(row) : null;
  }

  async inProgressRoomIds(): Promise<string[]> {
    const rooms = await prisma.gameRoom.findMany({
      where: { status: "inProgress" },
      select: { id: true },
    });
    return rooms.map((room) => room.id);
  }

  async idleLobbyIds(time: number): Promise<string[]> {
    const rooms = await prisma.gameRoom.findMany({
      where: { status: "waiting", lastActivityAt: { lte: new Date(time) } },
      select: { id: true },
    });
    return rooms.map((room) => room.id);
  }

  // Players, questions and answers go with the room (onDelete: Cascade).
  async deleteEndedBefore(time: number): Promise<number> {
    const { count } = await prisma.gameRoom.deleteMany({
      where: { status: { in: ["finished", "closed"] }, endedAt: { lt: new Date(time) } },
    });
    return count;
  }

  // Write-through (G8): compares the room before and after one action and writes only what changed,
  // in one transaction. Two database rules back up the engine: a question leaves "active" only if it
  // is still active (so there can never be two winners), and a player has one answer per question.
  async save(before: RoomState, after: RoomState): Promise<void> {
    await prisma.$transaction(async (tx) => {
      // A rematch clears the last game's questions; their answers go with them (onDelete: Cascade).
      const removed = before.questions.filter((b) => !after.questions.some((q) => q.id === b.id));
      if (removed.length > 0) {
        await tx.gameQuestion.deleteMany({ where: { id: { in: removed.map((q) => q.id) } } });
      }

      // New answers. The unique (question, player) rule turns a second one away (G9).
      const answers = after.questions.flatMap((q) => {
        const earlier = before.questions.find((b) => b.id === q.id)?.attempts ?? {};
        return Object.entries(q.attempts)
          .filter(([playerId]) => !earlier[playerId])
          .map(([playerId, attempt]) => ({
            gameQuestionId: q.id,
            playerId,
            selectedOptionId: attempt.optionId,
            status: attempt.correct ? ("correct" as const) : ("wrong" as const),
            receivedAt: new Date(attempt.receivedAt),
            responseTimeMs: attempt.responseTimeMs,
          }));
      });
      if (answers.length > 0) {
        try {
          await tx.answerSubmission.createMany({ data: answers });
        } catch (error) {
          if (isUniqueViolation(error)) throw new AppError("alreadyAnswered");
          throw error;
        }
      }

      // Questions: all of them are created when the game starts; after that only their progress changes.
      for (const q of after.questions) {
        const old = before.questions.find((b) => b.id === q.id);
        if (!old) {
          await tx.gameQuestion.create({
            data: { ...questionProgress(q), ...questionSetup(q, after.id) },
          });
        } else if (old.status === "active" && q.status !== "active") {
          // The claim (G8): close it only if nobody else closed it first.
          const claim = await tx.gameQuestion.updateMany({
            where: { id: q.id, status: "active" },
            data: questionProgress(q),
          });
          if (claim.count !== 1) throw new AppError("questionClosed");
        } else if (questionChanged(old, q)) {
          await tx.gameQuestion.update({ where: { id: q.id }, data: questionProgress(q) });
        }
      }

      // Players. Joining is saved by the REST join route, so only changes and removed players (lobby
      // leavers, and game leavers at a rematch) are written.
      for (const old of before.players) {
        const now = after.players.find((p) => p.id === old.id);
        if (!now) {
          await tx.gamePlayer.delete({ where: { id: old.id } });
        } else if (playerChanged(old, now)) {
          await tx.gamePlayer.update({
            where: { id: now.id },
            data: playerProgress(old, now, after.lastActivityAt),
          });
        }
      }

      // The room row changes with every action (lastActivityAt and stateVersion at least).
      await tx.gameRoom.update({
        where: { id: after.id },
        data: {
          status: after.status,
          phase: after.phase,
          endReason: after.endReason,
          decidedBy: after.decidedBy,
          hostPlayerId: after.hostPlayerId,
          currentQuestionIndex: after.currentQuestionIndex,
          nextQuestionAt: toDate(after.nextQuestionAt),
          stateVersion: after.stateVersion,
          gameNumber: after.gameNumber,
          // Only a rematch changes these.
          ...after.settings,
          lastActivityAt: new Date(after.lastActivityAt),
          startedAt: toDate(after.startedAt),
          endedAt: toDate(after.endedAt),
        },
      });
    });
  }
}

const toTime = (date: Date | null): number | null => date?.getTime() ?? null;
const toDate = (time: number | null): Date | null => (time === null ? null : new Date(time));

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

// The columns of a game question that never change after the game starts.
function questionSetup(q: GameQuestionState, roomId: string) {
  return {
    id: q.id,
    roomId,
    questionId: q.sourceQuestionId,
    position: q.position,
    phase: q.phase,
    shootoutQuestion: q.shootoutQuestion,
    snapshot: q.snapshot as unknown as Prisma.InputJsonValue,
  };
}

// The columns of a game question that change as it is played.
function questionProgress(q: GameQuestionState) {
  return {
    status: q.status,
    endReason: q.endReason,
    winnerPlayerId: q.winnerPlayerId,
    startedAt: toDate(q.startedAt),
    endsAt: toDate(q.endsAt),
    endedAt: toDate(q.endedAt),
  };
}

function questionChanged(a: GameQuestionState, b: GameQuestionState): boolean {
  return (
    a.status !== b.status ||
    a.endReason !== b.endReason ||
    a.winnerPlayerId !== b.winnerPlayerId ||
    a.startedAt !== b.startedAt ||
    a.endsAt !== b.endsAt ||
    a.endedAt !== b.endedAt
  );
}

function playerChanged(a: PlayerState, b: PlayerState): boolean {
  return (
    a.isHost !== b.isHost ||
    a.score !== b.score ||
    a.status !== b.status ||
    a.connection !== b.connection ||
    a.disconnectedAt !== b.disconnectedAt ||
    a.shootoutStatus !== b.shootoutStatus ||
    a.shootoutPoints !== b.shootoutPoints ||
    a.wins !== b.wins
  );
}

// A player's changing columns. lastSeenAt records when they dropped (load() reads it back as
// disconnectedAt), or when they came back.
function playerProgress(old: PlayerState, now: PlayerState, actionTime: number) {
  const lastSeenAt =
    now.disconnectedAt !== null
      ? new Date(now.disconnectedAt)
      : old.connection !== now.connection
        ? new Date(actionTime)
        : undefined;
  return {
    isHost: now.isHost,
    score: now.score,
    status: now.status,
    connectionStatus: now.connection,
    shootoutStatus: now.shootoutStatus,
    shootoutPoints: now.shootoutPoints,
    wins: now.wins,
    lastSeenAt,
  };
}

// Rebuilds the engine's state from a room's rows. Two things aren't stored and are worked out here:
// the stage (from the status, phase and questions) and a disconnected player's disconnectedAt (their
// lastSeenAt, which is set when they drop).
export function toRoomState(row: RoomRow): RoomState {
  const questions = row.questions.map((q): GameQuestionState => ({
    id: q.id,
    sourceQuestionId: q.questionId,
    position: q.position,
    phase: q.phase,
    shootoutQuestion: q.shootoutQuestion,
    status: q.status,
    endReason: q.endReason,
    // Written by the server from a QuestionSnapshot (G7), so its shape is known.
    snapshot: q.snapshot as unknown as QuestionSnapshot,
    winnerPlayerId: q.winnerPlayerId,
    startedAt: toTime(q.startedAt),
    endsAt: toTime(q.endsAt),
    endedAt: toTime(q.endedAt),
    attempts: Object.fromEntries(
      q.submissions.map((s) => [
        s.playerId,
        {
          optionId: s.selectedOptionId as OptionId,
          correct: s.status === "correct",
          receivedAt: s.receivedAt.getTime(),
          responseTimeMs: s.responseTimeMs,
        },
      ]),
    ),
  }));
  // In the lobby no question has been shown yet; the column's default is 0.
  const currentQuestionIndex = row.status === "waiting" ? -1 : row.currentQuestionIndex;

  return {
    id: row.id,
    code: row.code,
    status: row.status,
    stage: stageOf(row.status, row.phase, questions, currentQuestionIndex),
    phase: row.phase,
    settings: {
      categoryId: row.categoryId,
      questionCount: row.questionCount,
      questionDurationSec: row.questionDurationSec,
      revealDurationSec: row.revealDurationSec,
      maxPlayers: row.maxPlayers,
    },
    hostPlayerId: row.hostPlayerId,
    players: row.players.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      joinOrder: p.joinOrder,
      isHost: p.isHost,
      role: p.role,
      score: p.score,
      status: p.status,
      connection: p.connectionStatus,
      disconnectedAt: p.connectionStatus === "disconnected" ? p.lastSeenAt.getTime() : null,
      shootoutStatus: p.shootoutStatus,
      shootoutPoints: p.shootoutPoints,
      wins: p.wins,
    })),
    questions,
    currentQuestionIndex,
    nextQuestionAt: toTime(row.nextQuestionAt),
    endReason: row.endReason,
    decidedBy: row.decidedBy,
    stateVersion: row.stateVersion,
    gameNumber: row.gameNumber,
    lastActivityAt: row.lastActivityAt.getTime(),
    startedAt: toTime(row.startedAt),
    endedAt: toTime(row.endedAt),
  };
}

// Which screen the room is on (§24.1). A live question means "question"; a shootout whose questions
// haven't started yet is in its intro; any other running game is between questions, in a reveal.
function stageOf(
  status: RoomState["status"],
  phase: RoomState["phase"],
  questions: GameQuestionState[],
  currentQuestionIndex: number,
): Stage {
  // Only lobbies close; a game finishes instead.
  if (status === "waiting" || status === "closed") return "lobby";
  if (status === "finished") return "results";
  if (questions[currentQuestionIndex]?.status === "active") return "question";
  const shootoutStarted = questions.some((q) => q.phase === "shootout" && q.status !== "pending");
  if (phase === "shootout" && !shootoutStarted) return "shootoutIntro";
  return "reveal";
}
