// A real Socket.IO server on a free port, for tests that connect real clients. Call useSocketServer()
// at the top of a test file: it sets up before each test and tears down after. With `rest: true`
// the real Express app is served on the same port, as in production; `games` swaps in another
// GameManager (by default the app's own).

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach } from "vitest";
import { app } from "../app.js";
import { prisma } from "../db/prisma.js";
import { liveGames, setDelivery } from "../modules/game-store/live-games.js";
import type { GameManager } from "../modules/games/game.manager.js";
import { SocketTicketStore, socketTickets } from "../modules/players/socket-tickets.js";
import { createRoom, joinRoom } from "../modules/rooms/rooms.service.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../shared/rooms.js";
import { createSocketServer, type GameServer } from "../sockets/socket-server.js";
import { resetGameData } from "./helpers.js";

export function useSocketServer({
  rest = false,
  games,
}: { rest?: boolean; games?: () => GameManager } = {}) {
  const server = {
    // The ticket store's clock: a test moves it to make tickets expire (not with `rest`).
    now: Date.now(),
    io: undefined as unknown as GameServer,
    tickets: undefined as unknown as SocketTicketStore,
    url: "",
    // Every client connected in this test, in order; all are disconnected afterwards.
    clients: [] as ClientSocket[],

    // Connects with this handshake auth. Resolves with the socket once in, or rejects with the
    // server's error (message and data) if refused.
    connect(auth: object): Promise<ClientSocket> {
      const client = connectClient(server.url, {
        auth,
        transports: ["websocket"],
        reconnection: false,
        forceNew: true,
      });
      server.clients.push(client);
      return new Promise((resolve, reject) => {
        client.on("connect", () => resolve(client));
        client.on("connect_error", reject);
      });
    },

    // A fresh ticket for a player.
    ticketFor(player: { playerId: string; roomCode: string }): string {
      return server.tickets.issue({ playerId: player.playerId, roomCode: player.roomCode }).ticket;
    },

    // Ama (host) and Kofi in a lobby, made through the real room service.
    async lobby() {
      const ama = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
      const kofi = await joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
      const { id: roomId } = await prisma.gameRoom.findUniqueOrThrow({
        where: { code: ama.roomCode },
      });
      return { ama, kofi, roomCode: ama.roomCode, roomId };
    },
  };

  beforeEach(async () => {
    await resetGameData();
    server.now = Date.now();
    // With REST, tickets come from the real route, so the server must check them in the same store.
    server.tickets = rest ? socketTickets : new SocketTicketStore(() => server.now);
    const httpServer = rest ? createServer(app) : createServer();
    const sockets = createSocketServer(httpServer, { tickets: server.tickets, games: games?.() });
    server.io = sockets.io;
    // The app's one GameManager sends its messages through this server.
    setDelivery(sockets.deliver);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    server.url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const client of server.clients.splice(0)) client.disconnect();
    await server.io.close();
    // Closing marks the players disconnected; let that finish before the next test wipes the database.
    await liveGames.idle();
    liveGames.stop();
  });

  return server;
}
