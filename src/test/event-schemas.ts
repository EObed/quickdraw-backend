// The exact shape of every message the server sends (§24.1, G7, G19), for tests. Each schema is
// strict: a message with any extra key fails, so a winner's id, other players' scores or a correct
// answer can't be added to a message without a test noticing.

import { z } from "zod";
import type { PlayerEvents, RoomEvents } from "../shared/events.js";

const id = z.string().min(1);
const time = z.number();
const version = z.number().int().nonnegative();
const optionId = z.enum(["a", "b", "c", "d"]);
const settings = z.strictObject({
  categoryId: z.string().nullable(),
  questionCount: z.number().int(),
  questionDurationSec: z.number().int(),
  revealDurationSec: z.number().int(),
  maxPlayers: z.number().int(),
});

export const roomEventSchemas = {
  "room:playerJoined": z.strictObject({
    playerId: id,
    displayName: z.string(),
    stateVersion: version,
  }),
  "room:playerLeft": z.strictObject({ playerId: id, stateVersion: version }),
  "room:playerDisconnected": z.strictObject({ playerId: id, stateVersion: version }),
  "room:playerReconnected": z.strictObject({ playerId: id, stateVersion: version }),
  "room:hostChanged": z.strictObject({ hostPlayerId: id, stateVersion: version }),
  "game:started": z.strictObject({
    settings,
    totalQuestions: z.number().int(),
    firstQuestionAt: time,
    stateVersion: version,
  }),
  // Never the correct option (G7).
  "question:new": z.strictObject({
    questionId: id,
    phase: z.enum(["main", "shootout"]),
    number: z.number().int().positive(),
    total: z.number().int().positive(),
    shootoutQuestion: z.number().int().positive().nullable(),
    text: z.string(),
    options: z.array(z.strictObject({ id: optionId, text: z.string() })).length(4),
    startedAt: time,
    endsAt: time,
    serverNow: time,
    eligiblePlayerIds: z.array(id),
    stateVersion: version,
  }),
  // Never the winner, never scores (§24.1).
  "question:closed": z.strictObject({
    questionId: id,
    endReason: z.enum(["correctAnswer", "timeout", "allLockedOut", "gameEnded"]),
    correctOptionId: optionId,
    explanation: z.string(),
    nextQuestionAt: time,
    stateVersion: version,
  }),
  // Who is tied and on what score is announced; nothing about individual questions.
  "shootout:started": z.strictObject({
    contenderIds: z.array(id),
    tiedScore: z.number().int(),
    winsNeeded: z.number().int(),
    maxQuestions: z.number().int(),
    firstQuestionAt: time,
    stateVersion: version,
  }),
  // The end of the shootout and of the game: the only messages with everyone's points and scores.
  "shootout:finished": z.strictObject({
    result: z.enum(["won", "shared"]),
    winnerIds: z.array(id),
    points: z.record(z.string(), z.number().int()),
    questionsPlayed: z.number().int(),
    stateVersion: version,
  }),
  "game:finished": z.strictObject({
    endReason: z.enum(["completed", "hostEnded", "abandoned", "serverRestart"]),
    decidedBy: z.enum(["score", "shootout", "shared"]),
    winnerIds: z.array(id),
    standings: z.array(
      z.strictObject({
        playerId: id,
        displayName: z.string(),
        score: z.number().int(),
        status: z.enum(["active", "left"]),
        wins: z.number().int(),
      }),
    ),
    shootout: z
      .strictObject({
        contenderIds: z.array(id),
        points: z.record(z.string(), z.number().int()),
        questionsPlayed: z.number().int(),
      })
      .nullable(),
    stateVersion: version,
  }),
} satisfies { [E in keyof RoomEvents]: z.ZodType };

// Sent to one player only, about themselves.
export const playerEventSchemas = {
  "answer:feedback": z.strictObject({
    questionId: id,
    correct: z.boolean(),
    lockedOut: z.boolean(),
  }),
  "score:update": z.strictObject({
    score: z.number().int(),
    shootoutPoints: z.number().int(),
  }),
} satisfies { [E in keyof PlayerEvents]: z.ZodType };
