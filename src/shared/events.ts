// Socket.IO events shared with the frontend (guide §8, G19, G21). Event names are camelCase after the
// colon (README Decisions). Times are milliseconds since 1970. Every broadcast carries a rising
// stateVersion, so a client can tell when it has missed one.

import { z } from "zod";
import type { ApiResponse } from "./api.js";
import type { RematchSettings } from "./rooms.js";

// ─── Values used in the messages ─────────────────────────────────────

// Per-game option ids, given after shuffling, so an id says nothing about the answer (G7).
export type OptionId = "a" | "b" | "c" | "d";
export type GamePhase = "main" | "shootout";
export type QuestionEndReason = "correctAnswer" | "timeout" | "allLockedOut" | "gameEnded";
export type RoomEndReason = "completed" | "hostEnded" | "abandoned" | "serverRestart";
export type DecidedBy = "score" | "shootout" | "shared";
export type PlayerStatus = "active" | "left";

export type GameSettings = {
  // null = Mixed Bag.
  categoryId: string | null;
  questionCount: number;
  questionDurationSec: number;
  revealDurationSec: number;
  maxPlayers: number;
};

export type SafeOption = { id: OptionId; text: string };

// ─── Server → everyone in the room ───────────────────────────────────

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
    // Answering players only: a spectating host is never ranked. wins counts this game too.
    standings: {
      playerId: string;
      displayName: string;
      score: number;
      status: PlayerStatus;
      wins: number;
    }[];
    shootout: {
      contenderIds: string[];
      points: Record<string, number>;
      questionsPlayed: number;
    } | null;
    stateVersion: number;
  };
};

// ─── Server → one player ─────────────────────────────────────────────

export type PlayerEvents = {
  // The result of their own answer. Only the winner ever gets correct: true.
  "answer:feedback": { questionId: string; correct: boolean; lockedOut: boolean };
  // Their own score (and shootout points), never anyone else's.
  "score:update": { score: number; shootoutPoints: number };
};

// ─── The full room state ─────────────────────────────────────────────

// Where the room is, so a refresh shows the right screen (§24.1).
export type Stage = "lobby" | "question" | "reveal" | "shootoutIntro" | "results";
export type RoomStatus = "waiting" | "inProgress" | "finished" | "closed";
export type PlayerRole = "player" | "spectator";
export type ConnectionStatus = "connected" | "disconnected";
export type ShootoutStatus = "none" | "contender" | "out" | "winner";

// Everything one player needs to draw the room after joining or reconnecting (G19, §24.1): the
// room:join acknowledgement's data and the room:state event. The client replaces what it holds with
// this instead of replaying missed events. Each optional part is filled only on the screen that
// needs it; otherwise it is null. Never anyone else's score until the results.
export type RoomStateData = {
  roomCode: string;
  status: RoomStatus;
  stage: Stage;
  phase: GamePhase;
  settings: GameSettings;
  // 1 for the first game in the room; each rematch adds one.
  gameNumber: number;
  hostPlayerId: string | null;
  // In join order. No scores, but games won in this room so far (finished games, so not secret).
  players: {
    id: string;
    displayName: string;
    isHost: boolean;
    role: PlayerRole;
    status: PlayerStatus;
    connection: ConnectionStatus;
    wins: number;
  }[];
  // Only this player's own score and shootout points.
  me: {
    playerId: string;
    role: PlayerRole;
    score: number;
    shootoutStatus: ShootoutStatus;
    shootoutPoints: number;
    // Their attempt at the current question: "wrong" means locked out.
    attempt: "none" | "wrong" | "correct";
  };
  // The live question, exactly as question:new sent it (never the answer). Stage "question" only.
  question: Omit<RoomEvents["question:new"], "serverNow" | "stateVersion"> | null;
  // The question that just closed, exactly as question:closed sent it. Stage "reveal" only.
  lastClosed: Omit<RoomEvents["question:closed"], "stateVersion"> | null;
  // Once a shootout has started: who is in it and its rules.
  shootout: { contenderIds: string[]; winsNeeded: number; maxQuestions: number } | null;
  // The final results, exactly as game:finished sent them. Once the game has finished only.
  results: Omit<RoomEvents["game:finished"], "stateVersion"> | null;
  // When the next question (or the first shootout question) goes live, during a reveal or intro.
  nextQuestionAt: number | null;
  serverNow: number;
  stateVersion: number;
};

// ─── Client → server ─────────────────────────────────────────────────

// The socket handshake's `auth`: a fresh ticket from POST /api/rooms/:code/socket-ticket for every
// connect and reconnect. The player's token is never accepted here (G13).
export type SocketAuth = { ticket: string };

// Every client event ends with an acknowledgement callback: `{ ok: true, data }` or
// `{ ok: false, code, message }` (G18). Results arrive as the events above, so most acks carry no data.
export type Ack<T = null> = (response: ApiResponse<T>) => void;

// answer:submit's payload, checked on the server before the engine sees it. Strict: an unknown key
// (say, a "correct" or "score" field) is refused with validationError, never ignored.
export const answerSubmitSchema = z.strictObject({
  questionId: z.uuid(),
  optionId: z.enum(["a", "b", "c", "d"]),
});
export type AnswerSubmitPayload = z.infer<typeof answerSubmitSchema>;

export type ClientToServerEvents = {
  // No payload: the socket's ticket already says which player and room it is for (decided
  // 2026-12-12). The reply is the full room state.
  "room:join": (ack: Ack<RoomStateData>) => void;
  "room:leave": (ack: Ack) => void;
  // Host only.
  "game:start": (ack: Ack) => void;
  "game:end": (ack: Ack) => void;
  // Once the game has finished: back to the lobby for another game in the same room, with these
  // settings ({} keeps the last game's). Everyone is then sent room:state.
  "game:rematch": (payload: RematchSettings, ack: Ack) => void;
  "answer:submit": (payload: AnswerSubmitPayload, ack: Ack) => void;
};

export type ServerToClientEvents = {
  [E in keyof RoomEvents]: (payload: RoomEvents[E]) => void;
} & {
  [E in keyof PlayerEvents]: (payload: PlayerEvents[E]) => void;
} & {
  // The full room state, pushed when the server wants the client to start again from it, e.g. after
  // the host starts a rematch.
  "room:state": (payload: RoomStateData) => void;
  // This player connected somewhere else (another tab or device), so this socket is being dropped
  // (G15). Show "You joined from another tab" instead of reconnecting.
  "session:replaced": () => void;
};
