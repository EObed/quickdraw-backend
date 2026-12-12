// The one GameManager the app runs (G8: one backend instance, one live copy of each room). The REST
// routes, the sockets and the server all use it. Messages go nowhere until the Socket.IO server
// connects its delivery with setDelivery.

import { env } from "../../config/env.js";
import { GameManager, type GameManagerOptions } from "../games/game.manager.js";
import { PrismaGameStore } from "./prisma-game-store.js";

let delivery: GameManagerOptions["deliver"] = () => {};

export const liveGames = new GameManager({
  store: new PrismaGameStore(),
  deliver: (roomId, message) => delivery(roomId, message),
  // Solo starts only in development (G2).
  allowSoloStart: env.NODE_ENV === "development",
});

// Where liveGames sends its messages: Socket.IO, once it is running.
export function setDelivery(deliver: GameManagerOptions["deliver"]): void {
  delivery = deliver;
}
