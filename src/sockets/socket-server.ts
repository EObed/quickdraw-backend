// The Socket.IO server (guide §8). Typed from the shared event lists. Every socket passes the ticket
// check first; after that each player has at most one live socket (G15).

import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { env } from "../config/env.js";
import { socketTickets, type SocketTicketStore } from "../modules/players/socket-tickets.js";
import type { ClientToServerEvents, ServerToClientEvents } from "../shared/events.js";
import { logger } from "../utils/logger.js";
import { ticketAuth } from "./ticket-auth.js";

// Who a socket belongs to, set by the ticket check. Trust this, never ids sent in a payload.
export type SocketData = { playerId: string; roomId: string; roomCode: string };

export type GameServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;
export type GameSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

export function createSocketServer(
  httpServer: HttpServer,
  { tickets = socketTickets }: { tickets?: SocketTicketStore } = {},
): GameServer {
  const io: GameServer = new Server(httpServer, {
    cors: { origin: env.FRONTEND_ORIGIN },
    maxHttpBufferSize: 10_000,
  });
  io.use(ticketAuth(tickets));

  // Each player's live socket. A new one replaces the old (G15: the newest tab wins), which is told
  // why and dropped, so one player never answers from two places.
  const liveSockets = new Map<string, GameSocket>();

  io.on("connection", (socket) => {
    const { playerId } = socket.data;
    // The new socket is the live one first; then the old one is told and dropped.
    const old = liveSockets.get(playerId);
    liveSockets.set(playerId, socket);
    if (old) {
      old.emit("session:replaced");
      old.disconnect(true);
    }
    logger.debug({ socketId: socket.id, playerId }, "socket connected");

    socket.on("disconnect", () => {
      // A replaced socket must not remove the one that replaced it (its disconnect fires after the
      // new one is recorded).
      if (liveSockets.get(playerId) === socket) liveSockets.delete(playerId);
    });
  });

  return io;
}
