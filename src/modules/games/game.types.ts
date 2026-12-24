// Types for the game engine (guide §3.1). The engine is pure TypeScript: it never imports Prisma or
// Socket.IO (ESLint enforces this). Each engine function takes the current RoomState, an action and the
// time, and returns a NEW state plus a list of effects (messages to send, timers to set). Other code
// carries the effects out: Phase 4 saves the state change, Phase 5 sends the messages.
// Values are camelCase and match the database enums. Times are milliseconds since 1970 (Date.now()).

import type { ErrorCode } from "../../shared/errors.js";
import type {
  ConnectionStatus,
  DecidedBy,
  GamePhase,
  GameSettings,
  OptionId,
  PlayerEvents,
  PlayerRole,
  PlayerStatus,
  QuestionEndReason,
  RoomEndReason,
  RoomEvents,
  RoomStatus,
  ShootoutStatus,
  Stage,
} from "../../shared/events.js";

// The messages and the values in them are shared with the frontend (src/shared/events.ts).
export type {
  ConnectionStatus,
  DecidedBy,
  GamePhase,
  GameSettings,
  OptionId,
  PlayerEvents,
  PlayerRole,
  PlayerStatus,
  QuestionEndReason,
  RoomEndReason,
  RoomEvents,
  RoomStatus,
  SafeOption,
  ShootoutStatus,
  Stage,
} from "../../shared/events.js";

// ─── Values ──────────────────────────────────────────────────────────

export type QuestionStatus = "pending" | "active" | "answered" | "unanswered";
export type Difficulty = "easy" | "medium" | "hard";

// ─── Room state (one per room, kept in memory during play) ───────────

export type PlayerState = {
  id: string;
  displayName: string;
  joinOrder: number;
  isHost: boolean;
  role: PlayerRole;
  score: number;
  status: PlayerStatus;
  connection: ConnectionStatus;
  // When they last disconnected, for the 60 s host transfer (G3). null while connected.
  disconnectedAt: number | null;
  shootoutStatus: ShootoutStatus;
  shootoutPoints: number;
  // Games won in this room, kept across rematches.
  wins: number;
};

// The copy of a question used in this game, kept even if the question bank changes (§5).
// SERVER ONLY: correctOptionId must never be sent before the question closes.
export type QuestionSnapshot = {
  text: string;
  difficulty: Difficulty;
  // Already shuffled; ids a–d in display order.
  options: { id: OptionId; text: string }[];
  correctOptionId: OptionId;
  explanation: string;
};

// One player's single attempt at a question.
export type Attempt = {
  optionId: OptionId;
  correct: boolean;
  receivedAt: number;
  // receivedAt - question.startedAt (G20).
  responseTimeMs: number;
};

export type GameQuestionState = {
  id: string;
  // The question bank row it was copied from; null if that row was deleted later.
  sourceQuestionId: string | null;
  // 1, 2, 3 … in play order. Reserved shootout questions come after the main game.
  position: number;
  phase: GamePhase;
  // 1–5 during a shootout, otherwise null (§24.2).
  shootoutQuestion: number | null;
  status: QuestionStatus;
  endReason: QuestionEndReason | null;
  snapshot: QuestionSnapshot;
  winnerPlayerId: string | null;
  startedAt: number | null;
  endsAt: number | null;
  endedAt: number | null;
  // Keyed by player id: at most one attempt each.
  attempts: Record<string, Attempt>;
};

export type RoomState = {
  id: string;
  code: string;
  status: RoomStatus;
  stage: Stage;
  phase: GamePhase;
  settings: GameSettings;
  hostPlayerId: string | null;
  // In join order.
  players: PlayerState[];
  // Main-game questions first, then the reserved shootout questions.
  questions: GameQuestionState[];
  // Index into questions of the current (or last) question; -1 before the first one.
  currentQuestionIndex: number;
  // When the reveal ends and the next screen starts (§24.1).
  nextQuestionAt: number | null;
  endReason: RoomEndReason | null;
  decidedBy: DecidedBy | null;
  // Goes up by one with every change sent to players, so clients can ignore old messages (G19).
  stateVersion: number;
  // 1 for the first game in the room; each rematch adds one.
  gameNumber: number;
  lastActivityAt: number;
  startedAt: number | null;
  endedAt: number | null;
};

// ─── Inputs ──────────────────────────────────────────────────────────

// Everything the engine needs from the outside world, passed in so tests can control it.
export type EngineContext = {
  // The current time. Tests pass any time they like instead of waiting.
  now: number;
  // A number from 0 (included) to 1 (excluded), like Math.random. Used to shuffle options.
  random: () => number;
  // A new unique id, like crypto.randomUUID.
  newId: () => string;
  // Allows starting a game alone, for solo testing in development (G2).
  allowSoloStart: boolean;
};

// A question picked from the bank by the caller (the engine never reads the database).
export type SourceQuestion = {
  id: string;
  text: string;
  difficulty: Difficulty;
  explanation: string;
  options: { text: string; isCorrect: boolean }[];
};

// Something that happened to a room. The engine handles one at a time, in order (G8).
export type EngineAction =
  | { type: "playerJoined"; player: { id: string; displayName: string; joinOrder: number } }
  // questions: questionCount main questions, then up to 5 reserved for a shootout (at least 2).
  | { type: "startGame"; playerId: string; questions: SourceQuestion[] }
  | { type: "submitAnswer"; playerId: string; questionId: string; optionId: OptionId }
  | { type: "endGame"; playerId: string }
  // settings: the next game's, already merged with the last game's and checked against the bank.
  | { type: "rematch"; playerId: string; settings: GameSettings }
  | { type: "leave"; playerId: string }
  | { type: "playerDisconnected"; playerId: string }
  | { type: "playerReconnected"; playerId: string }
  | { type: "timerFired"; timer: Timer }
  // The server has just started and is taking this room back from the database (G10).
  | { type: "serverRestarted" }
  // The cleanup sweep found a lobby idle for 2 hours (G11).
  | { type: "lobbyExpired" };

// ─── Timers ──────────────────────────────────────────────────────────

// Each room has one timer per slot. Setting a slot replaces its old timer (G9).
export type TimerSlot = "progress" | "hostTransfer" | "abandon";

export type Timer =
  // A question's deadline (+ grace) has passed. Carries the question id so a stale timer can't close a newer one.
  | { slot: "progress"; kind: "questionDeadline"; questionId: string }
  // The reveal is over: show the next question, start the shootout intro or finish.
  | { slot: "progress"; kind: "revealOver" }
  // The "It's a tie!" intro is over: show the first shootout question.
  | { slot: "progress"; kind: "shootoutIntroOver" }
  // The host has been disconnected for 60 s (G3).
  | { slot: "hostTransfer"; kind: "hostTransfer"; hostPlayerId: string }
  // Every player has been disconnected for 10 minutes (G3).
  | { slot: "abandon"; kind: "abandon" };

// ─── Outputs ─────────────────────────────────────────────────────────

// One effect per kind of message. The types make it impossible to broadcast a private event:
// score:update only exists as a "send" to a single player.
export type BroadcastEffect = {
  [E in keyof RoomEvents]: { type: "broadcast"; event: E; payload: RoomEvents[E] };
}[keyof RoomEvents];

export type SendEffect = {
  [E in keyof PlayerEvents]: { type: "send"; playerId: string; event: E; payload: PlayerEvents[E] };
}[keyof PlayerEvents];

// Everyone in the room is sent their own full room:state, to start again from it (after a rematch).
export type PushRoomStateEffect = { type: "pushRoomState" };

export type Effect =
  | BroadcastEffect
  | SendEffect
  | PushRoomStateEffect
  | { type: "setTimer"; at: number; timer: Timer }
  | { type: "clearTimer"; slot: TimerSlot };

// What every engine function returns. A rejection changes nothing and becomes the ack's error (G18).
export type EngineResult =
  | { ok: true; state: RoomState; effects: Effect[] }
  | { ok: false; code: ErrorCode; message?: string };
