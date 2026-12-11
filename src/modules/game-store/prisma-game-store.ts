// The GameStore backed by PostgreSQL through Prisma (G8, G10). It turns database rows into the
// engine's RoomState and back, so the engine and the GameManager never touch the database.

import { prisma } from "../../db/prisma.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { GameStore } from "../games/game.store.js";
import type {
  GameQuestionState,
  OptionId,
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
}

const toTime = (date: Date | null): number | null => date?.getTime() ?? null;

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
    })),
    questions,
    currentQuestionIndex,
    nextQuestionAt: toTime(row.nextQuestionAt),
    endReason: row.endReason,
    decidedBy: row.decidedBy,
    stateVersion: row.stateVersion,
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
  if (status === "waiting") return "lobby";
  if (status === "finished" || status === "closed") return "results";
  if (questions[currentQuestionIndex]?.status === "active") return "question";
  const shootoutStarted = questions.some((q) => q.phase === "shootout" && q.status !== "pending");
  if (phase === "shootout" && !shootoutStarted) return "shootoutIntro";
  return "reveal";
}
