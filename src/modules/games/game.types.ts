// Types for the game engine (guide §3.1). The engine is pure TypeScript: it never imports Prisma or
// Socket.IO (ESLint enforces this). Each engine function takes the current RoomState, an action and the
// time, and returns a NEW state plus a list of effects (messages to send, timers to set). Other code
// carries the effects out: Phase 4 saves the state change, Phase 5 sends the messages.
// Values are camelCase and match the database enums. Times are milliseconds since 1970 (Date.now()).

import type { ErrorCode } from "../../shared/errors.js";

// ─── Values ──────────────────────────────────────────────────────────

export type RoomStatus = "waiting" | "inProgress" | "finished" | "closed";
export type GamePhase = "main" | "shootout";
// Where the room is right now, so a refresh shows the right screen (§24.1).
export type Stage = "lobby" | "question" | "reveal" | "shootoutIntro" | "results";
export type RoomEndReason = "completed" | "hostEnded" | "abandoned" | "serverRestart";
export type DecidedBy = "score" | "shootout" | "shared";
export type PlayerStatus = "active" | "left";
// "spectator": a host who runs and watches the game but never answers, scores or ranks.
export type PlayerRole = "player" | "spectator";
export type ConnectionStatus = "connected" | "disconnected";
export type ShootoutStatus = "none" | "contender" | "out" | "winner";
export type QuestionStatus = "pending" | "active" | "answered" | "unanswered";
export type QuestionEndReason = "correctAnswer" | "timeout" | "allLockedOut" | "gameEnded";
export type Difficulty = "easy" | "medium" | "hard";

// Per-game option ids, given after shuffling, so an id says nothing about the answer (G7).
export type OptionId = "a" | "b" | "c" | "d";

// ─── Room state (one per room, kept in memory during play) ───────────

export type GameSettings = {
  // null = Mixed Bag.
  categoryId: string | null;
  questionCount: number;
  questionDurationSec: number;
  revealDurationSec: number;
  maxPlayers: number;
};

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

// ─── Messages to players ─────────────────────────────────────────────
// Phase 5 sends these over Socket.IO and will move them into src/shared/ for the frontend.

export type SafeOption = { id: OptionId; text: string };

// Sent to everyone in the room.
export type RoomEvents = {
  "room:playerJoined": { playerId: string; displayName: string; stateVersion: number };
  "room:playerLeft": { playerId: string; stateVersion: number };
  "room:playerDisconnected": { playerId: string; stateVersion: number };
  "room:playerReconnected": { playerId: string; stateVersion: number };
  "room:hostChanged": { hostPlayerId: string; stateVersion: number };
  "game:started": {
    settings: GameSettings;
    totalQuestions: number;
    firstQuestionAt: number;
    stateVersion: number;
  };
  // Never contains the correct option (G7).
  "question:new": {
    questionId: string;
    phase: GamePhase;
    // 1-based number within its phase, and how many there are (5 = the shootout maximum).
    number: number;
    total: number;
    shootoutQuestion: number | null;
    text: string;
    options: SafeOption[];
    startedAt: number;
    endsAt: number;
    serverNow: number;
    // Who may answer: everyone active in the main game, the contenders in a shootout.
    eligiblePlayerIds: string[];
    stateVersion: number;
  };
  // Never names the winner and never carries scores (§24.1).
  "question:closed": {
    questionId: string;
    endReason: QuestionEndReason;
    correctOptionId: OptionId;
    explanation: string;
    nextQuestionAt: number;
    stateVersion: number;
  };
  "shootout:started": {
    contenderIds: string[];
    tiedScore: number;
    winsNeeded: number;
    maxQuestions: number;
    firstQuestionAt: number;
    stateVersion: number;
  };
  "shootout:finished": {
    result: "won" | "shared";
    winnerIds: string[];
    // Final shootout points per contender, shown only now that it is over.
    points: Record<string, number>;
    questionsPlayed: number;
    stateVersion: number;
  };
  // The only message with everyone's scores (§24.1).
  "game:finished": {
    endReason: RoomEndReason;
    decidedBy: DecidedBy;
    winnerIds: string[];
    // Answering players only: a spectating host is never ranked.
    standings: { playerId: string; displayName: string; score: number; status: PlayerStatus }[];
    shootout: {
      contenderIds: string[];
      points: Record<string, number>;
      questionsPlayed: number;
    } | null;
    stateVersion: number;
  };
};

// Sent to one player only.
export type PlayerEvents = {
  // The result of their own answer. Only the winner ever gets correct: true.
  "answer:feedback": { questionId: string; correct: boolean; lockedOut: boolean };
  // Their own score (and shootout points), never anyone else's.
  "score:update": { score: number; shootoutPoints: number };
};

// ─── Outputs ─────────────────────────────────────────────────────────

// One effect per kind of message. The types make it impossible to broadcast a private event:
// score:update only exists as a "send" to a single player.
export type BroadcastEffect = {
  [E in keyof RoomEvents]: { type: "broadcast"; event: E; payload: RoomEvents[E] };
}[keyof RoomEvents];

export type SendEffect = {
  [E in keyof PlayerEvents]: { type: "send"; playerId: string; event: E; payload: PlayerEvents[E] };
}[keyof PlayerEvents];

export type Effect =
  | BroadcastEffect
  | SendEffect
  | { type: "setTimer"; at: number; timer: Timer }
  | { type: "clearTimer"; slot: TimerSlot };

// What every engine function returns. A rejection changes nothing and becomes the ack's error (G18).
export type EngineResult =
  | { ok: true; state: RoomState; effects: Effect[] }
  | { ok: false; code: ErrorCode; message?: string };
