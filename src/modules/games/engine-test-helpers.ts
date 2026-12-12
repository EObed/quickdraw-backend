// Shared helpers for the game engine tests. Not used by the app.

import { createLobbyState } from "./game.engine.js";
import type {
  EngineContext,
  GameSettings,
  PlayerRole,
  RoomState,
  SourceQuestion,
} from "./game.types.js";

export const START = 1_000_000;

// A predictable "random" generator (mulberry32): the same seed always gives the same numbers,
// so shuffles are the same on every run, yet still mixed up.
export function seededRandom(seed = 42): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A context whose time, randomness and ids the test controls.
export function makeContext(overrides: Partial<EngineContext> = {}): EngineContext {
  let id = 0;
  return {
    now: START,
    random: seededRandom(),
    newId: () => `gq-${++id}`,
    allowSoloStart: false,
    ...overrides,
  };
}

export const DEFAULT_SETTINGS: GameSettings = {
  categoryId: null,
  questionCount: 10,
  questionDurationSec: 20,
  revealDurationSec: 4,
  maxPlayers: 12,
};

// A lobby with p1 (the host), p2, p3 … named Player 1, Player 2 … playerCount includes the host.
export function makeLobby(
  playerCount = 3,
  settings: Partial<GameSettings> = {},
  hostRole: PlayerRole = "player",
): RoomState {
  const state = createLobbyState({
    id: "room-1",
    code: "K7QX2M",
    settings: { ...DEFAULT_SETTINGS, ...settings },
    host: { id: "p1", displayName: "Player 1", role: hostRole },
    now: START,
  });
  for (let n = 2; n <= playerCount; n++) {
    state.players.push({
      ...state.players[0]!,
      id: `p${n}`,
      displayName: `Player ${n}`,
      joinOrder: n,
      isHost: false,
      role: "player",
    });
  }
  return state;
}

// `count` bank questions q1, q2 … Each one's correct answer is the text "Right N" (listed first).
export function makeQuestions(count: number): SourceQuestion[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `q${i + 1}`,
    text: `Question ${i + 1}?`,
    difficulty: "easy" as const,
    explanation: `Because ${i + 1}.`,
    options: [
      { text: `Right ${i + 1}`, isCorrect: true },
      { text: `Wrong A${i + 1}`, isCorrect: false },
      { text: `Wrong B${i + 1}`, isCorrect: false },
      { text: `Wrong C${i + 1}`, isCorrect: false },
    ],
  }));
}

// A GameStore that keeps rooms in a Map instead of a database, and records every save.
export function memoryStore(rooms: RoomState[] = []) {
  const saved = new Map(rooms.map((room) => [room.id, room]));
  const saves: { before: RoomState; after: RoomState }[] = [];
  return {
    saves,
    saved,
    load: async (roomId: string) => saved.get(roomId) ?? null,
    save: async (before: RoomState, after: RoomState) => {
      saves.push({ before, after });
      saved.set(after.id, after);
    },
    inProgressRoomIds: async () =>
      [...saved.values()].filter((room) => room.status === "inProgress").map((room) => room.id),
    idleLobbyIds: async (time: number) =>
      [...saved.values()]
        .filter((room) => room.status === "waiting" && room.lastActivityAt <= time)
        .map((room) => room.id),
    deleteEndedBefore: async (time: number) => {
      const old = [...saved.values()].filter(
        (room) =>
          (room.status === "finished" || room.status === "closed") &&
          room.endedAt !== null &&
          room.endedAt < time,
      );
      for (const room of old) saved.delete(room.id);
      return old.length;
    },
  };
}
