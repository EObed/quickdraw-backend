// Error tracking starts first, so failures during startup are caught too.
import { flushErrorTracking, startErrorTracking } from "./instrument.js";
import { createServer } from "node:http";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./db/prisma.js";
import { liveGames, setDelivery } from "./modules/game-store/live-games.js";
import { socketTickets } from "./modules/players/socket-tickets.js";
import { createShutdown } from "./shutdown.js";
import { createSocketServer } from "./sockets/socket-server.js";
import { logger } from "./utils/logger.js";

const tracking = startErrorTracking();
logger.info(`error tracking ${tracking ? "on (Sentry)" : "off (no SENTRY_DSN)"}`);

const httpServer = createServer(app);

// Sockets attach to the same HTTP server, and the game's messages go out through them.
const sockets = createSocketServer(httpServer);
setDelivery(sockets.deliver);

// Games that were running when the server stopped are taken back before anyone can connect (G10).
const recovered = await liveGames.recover();
logger.info(recovered, "recovered running games");
// Closes idle lobbies and deletes old rooms now and every 15 minutes (G11).
liveGames.startCleanup();
// Throws away socket tickets that expired unused, every minute.
socketTickets.startSweeping();

httpServer.listen(env.PORT, () => {
  logger.info(`QuickDraw API listening on http://localhost:${env.PORT}`);
});

// A deploy stops this server with SIGTERM (Ctrl+C sends SIGINT): finish what's in flight first.
const shutdown = createShutdown({
  stopTimers: () => {
    liveGames.stop();
    socketTickets.stop();
  },
  closeSockets: () => sockets.io.close(),
  finishActions: () => liveGames.idle(),
  flushErrors: () => flushErrorTracking(),
  closeDatabase: () => prisma.$disconnect(),
  exit: (code) => process.exit(code),
});
process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));
