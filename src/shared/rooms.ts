import { z } from "zod";
import {
  DISPLAY_NAME_LENGTH,
  MAX_PLAYERS,
  QUESTION_COUNTS,
  QUESTION_DURATION_SEC,
  REVEAL_DURATION_SEC,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from "./game.js";

// A room code typed by a player: " k7qx2m " is cleaned up to "K7QX2M" (G12).
export const roomCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`),
    "That is not a valid room code",
  );

// Letters (any language), digits, spaces, emoji and basic punctuation: . , ' - _
// The extra emoji parts glue emoji together: skin tones, flags, keycaps and joined emoji like 👨‍👩‍👧.
const DISPLAY_NAME_PATTERN =
  /^(?:[\p{L}\p{N} .,'\-_\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}]|\u200D|\uFE0F|\u20E3)+$/u;

// One joined emoji like 👨‍👩‍👧 is several code points, so a name can be longer underneath than it looks.
// This cap stops someone stuffing hundreds of hidden joiners into "one" character.
const DISPLAY_NAME_MAX_CODE_POINTS = 80;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Counts characters the way a person sees them: 👨‍👩‍👧 counts as 1.
export function countVisibleCharacters(text: string): number {
  return [...graphemeSegmenter.segment(text)].length;
}

// A player's display name (README Decisions, G2). Cleaned up before the length check.
export const displayNameSchema = z
  .string()
  .trim()
  // "Ama   Kofi" becomes "Ama Kofi", so the two can't pass as different names.
  .overwrite((name) => name.replace(/\s+/g, " "))
  .normalize("NFC")
  .min(DISPLAY_NAME_LENGTH.min, "Enter a name")
  .max(DISPLAY_NAME_MAX_CODE_POINTS, "That name is too long")
  .refine(
    (name) => countVisibleCharacters(name) <= DISPLAY_NAME_LENGTH.max,
    `Use at most ${DISPLAY_NAME_LENGTH.max} characters`,
  )
  .regex(DISPLAY_NAME_PATTERN, "Use letters, numbers, spaces, emoji and . , ' - _ only");

// The form used to compare names in a room, so "Ama" and "ama" clash (GamePlayer.normalizedName).
// Expects a name that already passed displayNameSchema.
export function normalizeName(displayName: string): string {
  return displayName.toLowerCase();
}

// Each room setting's rules (README Decisions, G5), without defaults.
// The server also checks questionCount against the category's allowedQuestionCounts, which needs the database.
const settingFields = {
  // null = Mixed Bag.
  categoryId: z.uuid().nullable(),
  questionCount: z.literal(QUESTION_COUNTS),
  questionDurationSec: z.int().min(QUESTION_DURATION_SEC.min).max(QUESTION_DURATION_SEC.max),
  revealDurationSec: z.int().min(REVEAL_DURATION_SEC.min).max(REVEAL_DURATION_SEC.max),
  // Answering players only: a spectating host doesn't take a seat.
  maxPlayers: z.int().min(MAX_PLAYERS.min).max(MAX_PLAYERS.max),
};

// The settings a host picks when creating a room. Missing fields get their default. Unknown fields
// are rejected.
export const roomSettingsSchema = z.strictObject({
  categoryId: settingFields.categoryId.default(null),
  questionCount: settingFields.questionCount.default(10),
  questionDurationSec: settingFields.questionDurationSec.default(QUESTION_DURATION_SEC.default),
  revealDurationSec: settingFields.revealDurationSec.default(REVEAL_DURATION_SEC.default),
  maxPlayers: settingFields.maxPlayers.default(MAX_PLAYERS.default),
});

export type RoomSettings = z.infer<typeof roomSettingsSchema>;

// game:rematch's payload: the settings for the next game in the same room. A missing field keeps the
// last game's value, so {} plays again with the same rules. Unknown fields are rejected.
export const rematchSettingsSchema = z.strictObject(settingFields).partial();

export type RematchSettings = z.infer<typeof rematchSettingsSchema>;

// "player" answers and scores. "spectator" is a host who only runs and watches the game, for example
// on a big screen at a games night: never answers, never scores, doesn't take a player seat.
export const PLAYER_ROLES = ["player", "spectator"] as const;
export type PlayerRoleValue = (typeof PLAYER_ROLES)[number];

// POST /api/rooms: the host's name and role plus the room settings, side by side. Missing fields get their default.
export const createRoomBodySchema = z.strictObject({
  displayName: displayNameSchema,
  hostRole: z.enum(PLAYER_ROLES).default("player"),
  ...roomSettingsSchema.shape,
});

export type CreateRoomBody = z.input<typeof createRoomBodySchema>;

// POST /api/rooms/:code/join
export const joinRoomBodySchema = z.strictObject({
  displayName: displayNameSchema,
});

export type JoinRoomBody = z.input<typeof joinRoomBodySchema>;

// The reply to both create and join. The frontend stores the token under trivia:session:<roomCode> (G13).
export type PlayerSessionData = {
  roomCode: string;
  playerId: string;
  token: string;
};

// Values the frontend sees for a room and a player (camelCase, matching the database enums).
export type RoomStatusValue = "waiting" | "inProgress" | "finished" | "closed";
export type ConnectionStatusValue = "connected" | "disconnected";

// GET /api/rooms/:code: what anyone with the code may see. No tokens and no scores (scores stay hidden, §24.1).
export type LobbyPlayer = {
  id: string;
  displayName: string;
  isHost: boolean;
  role: PlayerRoleValue;
  connectionStatus: ConnectionStatusValue;
  // Games won in this room so far (rematches keep them).
  wins: number;
};

export type RoomLobbyData = {
  roomCode: string;
  status: RoomStatusValue;
  // null = Mixed Bag.
  categoryId: string | null;
  categoryName: string | null;
  questionCount: number;
  questionDurationSec: number;
  revealDurationSec: number;
  maxPlayers: number;
  // 1 for the first game in the room; each rematch adds one.
  gameNumber: number;
  hostPlayerId: string | null;
  // In join order.
  players: LobbyPlayer[];
};
