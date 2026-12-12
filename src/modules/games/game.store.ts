// Where the GameManager keeps rooms between restarts (G8, G10). This file only describes what a store
// can do, so the manager stays free of database code; the Prisma version is in src/modules/game-store.

import type { RoomState } from "./game.types.js";

export interface GameStore {
  // The room's full live state, rebuilt from storage, or null if there is no such room.
  load(roomId: string): Promise<RoomState | null>;
  // Writes what changed between two states of one room, all or nothing. Throws an AppError with
  // code questionClosed or alreadyAnswered when the stored room no longer allows the change (G8).
  save(before: RoomState, after: RoomState): Promise<void>;
  // The ids of every room with a game in progress, for restart recovery (G10).
  inProgressRoomIds(): Promise<string[]>;
  // The ids of every lobby with no activity after `time`, for the cleanup sweep (G11).
  idleLobbyIds(time: number): Promise<string[]>;
  // Deletes every finished or closed room that ended before `time`, with its players, questions and
  // answers (G11). Returns how many rooms were deleted.
  deleteEndedBefore(time: number): Promise<number>;
}
