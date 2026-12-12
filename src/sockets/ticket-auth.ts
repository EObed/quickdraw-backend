// The Socket.IO handshake check (G13, "QuickDraw Backend - Socket Ticket" §4). A socket gets in only
// with a fresh, unused ticket from POST /api/rooms/:code/socket-ticket. The player's token is never
// accepted here. Every ticket problem gets the same `unauthorized`, so a reply never says which.

import { prisma } from "../db/prisma.js";
import type { ErrorCode } from "../shared/errors.js";
import type { SocketTicketStore } from "../modules/players/socket-tickets.js";
import { logger } from "../utils/logger.js";
import type { GameSocket } from "./socket-server.js";

// A ticket from SocketTicketStore: 32 random bytes in base64url are always 43 characters.
const TICKET = /^[A-Za-z0-9_-]{43}$/;

// The browser sees this in connect_error: err.message and err.data.code are the code.
function rejection(code: ErrorCode): Error {
  return Object.assign(new Error(code), { data: { code } });
}

export function ticketAuth(tickets: SocketTicketStore) {
  return async (socket: GameSocket, next: (err?: Error) => void): Promise<void> => {
    const refuse = (reason: string) => {
      // The reason helps when a player says they can't connect (G28). Never the ticket itself.
      logger.debug({ socketId: socket.id, reason }, "socket refused");
      next(rejection("unauthorized"));
    };

    const { ticket } = socket.handshake.auth as { ticket?: unknown };
    if (typeof ticket !== "string" || !TICKET.test(ticket)) return refuse("no ticket");

    // Used up here, before anything else, so a second handshake with it fails (single use).
    const owner = tickets.redeem(ticket);
    if (!owner) return refuse("unknown, used or expired ticket");

    try {
      const player = await prisma.gamePlayer.findUnique({
        where: { id: owner.playerId },
        select: { status: true, roomId: true, room: { select: { code: true, status: true } } },
      });
      if (!player || player.room.code !== owner.roomCode) return refuse("player not found");
      if (player.status === "left") return refuse("player left");
      if (player.room.status === "closed") return refuse("room closed");

      socket.data = { playerId: owner.playerId, roomId: player.roomId, roomCode: owner.roomCode };
      next();
    } catch (error) {
      logger.error({ err: error, socketId: socket.id }, "socket handshake failed");
      next(rejection("internalError"));
    }
  };
}
