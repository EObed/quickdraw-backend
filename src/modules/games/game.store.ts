// Where the GameManager keeps rooms between restarts (G8, G10). This file only describes what a store
// can do, so the manager stays free of database code; the Prisma version is in src/modules/game-store.

import type { RoomState } from "./game.types.js";

export interface GameStore {
  // The room's full live state, rebuilt from storage, or null if there is no such room.
  load(roomId: string): Promise<RoomState | null>;
}
