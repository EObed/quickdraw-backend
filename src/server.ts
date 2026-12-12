import { createServer } from "node:http";
import { Server } from "socket.io";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { PrismaGameStore } from "./modules/game-store/prisma-game-store.js";
import { GameManager } from "./modules/games/game.manager.js";
import { socketTickets } from "./modules/players/socket-tickets.js";
import type { ClientToServerEvents, ServerToClientEvents } from "./shared/events.js";
import { logger } from "./utils/logger.js";

const httpServer = createServer(app);

// Typed from the shared event lists, so an event name or payload the frontend doesn't know won't compile.
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: { origin: env.FRONTEND_ORIGIN },
  maxHttpBufferSize: 10_000,
});

// Messages go nowhere until Phase 5 connects the GameManager to Socket.IO.
const games = new GameManager({
  store: new PrismaGameStore(),
  deliver: () => {},
  allowSoloStart: env.NODE_ENV === "development",
});

io.on("connection", (socket) => {
  logger.debug({ socketId: socket.id }, "socket connected");
});

// Games that were running when the server stopped are taken back before anyone can connect (G10).
const recovered = await games.recover();
logger.info(recovered, "recovered running games");
// Closes idle lobbies and deletes old rooms now and every 15 minutes (G11).
games.startCleanup();
// Throws away socket tickets that expired unused, every minute.
socketTickets.startSweeping();

httpServer.listen(env.PORT, () => {
  logger.info(`QuickDraw API listening on http://localhost:${env.PORT}`);
});
