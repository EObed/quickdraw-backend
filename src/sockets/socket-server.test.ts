// The socket handshake and one socket per player, with a real server and real clients
// ("QuickDraw Backend - Socket Ticket" §7, G13, G15).

import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../db/prisma.js";
import { liveGames, setDelivery } from "../modules/game-store/live-games.js";
import { SocketTicketStore, TICKET_LIFETIME_MS } from "../modules/players/socket-tickets.js";
import { createRoom, joinRoom } from "../modules/rooms/rooms.service.js";
import { createRoomBodySchema, joinRoomBodySchema } from "../shared/rooms.js";
import { resetGameData } from "../test/helpers.js";
import { logger } from "../utils/logger.js";
import { createSocketServer, type GameServer } from "./socket-server.js";

let now = Date.now();
let tickets: SocketTicketStore;
let httpServer: HttpServer;
let io: GameServer;
let url: string;
const clients: ClientSocket[] = [];

beforeEach(async () => {
  await resetGameData();
  now = Date.now();
  // A ticket store whose clock the test can move.
  tickets = new SocketTicketStore(() => now);
  httpServer = createServer();
  const sockets = createSocketServer(httpServer, { tickets });
  io = sockets.io;
  // The app's one GameManager sends its messages through this server.
  setDelivery(sockets.deliver);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  await io.close();
  // Closing marks the players disconnected; let that finish before the next test wipes the database.
  await liveGames.idle();
});

// Connects with this handshake auth. Resolves with the socket once in, or rejects with the server's
// error (message and data) if refused.
function connect(auth: object): Promise<ClientSocket> {
  const client = connectClient(url, {
    auth,
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
  clients.push(client);
  return new Promise((resolve, reject) => {
    client.on("connect", () => resolve(client));
    client.on("connect_error", reject);
  });
}

// Ama (host) and Kofi in a lobby.
async function lobby() {
  const ama = await createRoom(createRoomBodySchema.parse({ displayName: "Ama" }));
  const kofi = await joinRoom(ama.roomCode, joinRoomBodySchema.parse({ displayName: "Kofi" }));
  const { id: roomId } = await prisma.gameRoom.findUniqueOrThrow({ where: { code: ama.roomCode } });
  return { ama, kofi, roomCode: ama.roomCode, roomId };
}

const ticketFor = (player: { playerId: string; roomCode: string }) =>
  tickets.issue({ playerId: player.playerId, roomCode: player.roomCode }).ticket;

const refusal = { message: "unauthorized", data: { code: "unauthorized" } };

describe("the socket handshake", () => {
  it("lets in a fresh ticket and knows whose socket it is", async () => {
    const { ama } = await lobby();

    const client = await connect({ ticket: ticketFor(ama) });

    const [socket] = await io.fetchSockets();
    expect(socket?.id).toBe(client.id);
    expect(socket?.data).toEqual({
      playerId: ama.playerId,
      roomId: expect.any(String),
      roomCode: ama.roomCode,
    });
  });

  it("refuses the same ticket a second time", async () => {
    const { ama } = await lobby();
    const ticket = ticketFor(ama);
    await connect({ ticket });

    await expect(connect({ ticket })).rejects.toMatchObject(refusal);
  });

  it("refuses a ticket 60 seconds old", async () => {
    const { ama } = await lobby();
    const ticket = ticketFor(ama);
    now += TICKET_LIFETIME_MS;

    await expect(connect({ ticket })).rejects.toMatchObject(refusal);
  });

  it("refuses the player's token, and a missing or malformed ticket", async () => {
    const { ama } = await lobby();

    for (const auth of [{ token: ama.token }, {}, { ticket: 42 }, { ticket: "x".repeat(43) }]) {
      await expect(connect(auth)).rejects.toMatchObject(refusal);
    }
  });

  it("refuses a player who has left, and a closed room", async () => {
    const { ama, kofi, roomCode } = await lobby();
    const kofiTicket = ticketFor(kofi);
    const amaTicket = ticketFor(ama);

    await prisma.gamePlayer.update({ where: { id: kofi.playerId }, data: { status: "left" } });
    await expect(connect({ ticket: kofiTicket })).rejects.toMatchObject(refusal);

    await prisma.gameRoom.update({ where: { code: roomCode }, data: { status: "closed" } });
    await expect(connect({ ticket: amaTicket })).rejects.toMatchObject(refusal);
  });

  it("never logs the ticket or the token", async () => {
    const methods = ["trace", "debug", "info", "warn", "error"] as const;
    const spies = methods.map((method) => vi.spyOn(logger, method));
    const { ama } = await lobby();
    const ticket = ticketFor(ama);

    await connect({ ticket });
    await connect({ ticket }).catch(() => undefined);
    await connect({ token: ama.token }).catch(() => undefined);

    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    // Something was logged (connected, refused), but never the secrets.
    expect(logged).toContain("socket refused");
    expect(logged).not.toContain(ticket);
    expect(logged).not.toContain(ama.token);
    for (const spy of spies) spy.mockRestore();
  });
});

describe("one socket per player (G15)", () => {
  it("tells the old socket session:replaced and drops it when the player connects again", async () => {
    const { ama, kofi } = await lobby();
    const firstTab = await connect({ ticket: ticketFor(ama) });
    const kofiTab = await connect({ ticket: ticketFor(kofi) });
    const replaced = new Promise<void>((resolve) => firstTab.on("session:replaced", resolve));
    const dropped = new Promise<string>((resolve) => firstTab.on("disconnect", resolve));

    const secondTab = await connect({ ticket: ticketFor(ama) });

    await replaced;
    expect(await dropped).toBe("io server disconnect");
    expect(secondTab.connected).toBe(true);
    // Kofi is a different player and is left alone.
    expect(kofiTab.connected).toBe(true);
    const sockets = await io.fetchSockets();
    expect(sockets.map((s) => s.id).sort()).toEqual([secondTab.id, kofiTab.id].sort());
  });

  it("keeps the new socket when the replaced one finishes disconnecting", async () => {
    const { ama } = await lobby();
    const firstTab = await connect({ ticket: ticketFor(ama) });
    const dropped = new Promise((resolve) => firstTab.on("disconnect", resolve));
    await connect({ ticket: ticketFor(ama) });
    await dropped;

    // A third tab still replaces the second: the second was still remembered as the live one.
    const secondTab = clients[1]!;
    const replaced = new Promise<void>((resolve) => secondTab.on("session:replaced", resolve));
    await connect({ ticket: ticketFor(ama) });
    await replaced;
  });
});

describe("lobby presence (5.2)", () => {
  // Everything a client receives, in order.
  function recorder(client: ClientSocket) {
    const received: { event: string; payload: unknown }[] = [];
    client.onAny((event: string, payload: unknown) => received.push({ event, payload }));
    return received;
  }
  const next = (client: ClientSocket, event: string) =>
    new Promise<Record<string, unknown>>((resolve) => client.once(event, resolve));
  const join = (client: ClientSocket) => client.emitWithAck("room:join");

  it("replies to room:join with the room state, and joins the room's channel", async () => {
    const { ama, kofi, roomCode } = await lobby();
    const client = await connect({ ticket: ticketFor(ama) });

    const reply = await join(client);

    expect(reply.ok).toBe(true);
    expect(reply.data).toMatchObject({
      roomCode,
      stage: "lobby",
      me: { playerId: ama.playerId, score: 0 },
    });
    expect(reply.data.players.map((p: { id: string }) => p.id)).toEqual([
      ama.playerId,
      kofi.playerId,
    ]);
    const [socket] = await io.fetchSockets();
    expect(socket?.rooms.has(`room:${roomCode}`)).toBe(true);
  });

  it("two players see each other join, drop and come back", async () => {
    const { ama, kofi, roomCode } = await lobby();
    const amaClient = await connect({ ticket: ticketFor(ama) });
    await join(amaClient);

    // Esi joins over REST: Ama sees her arrive.
    const joined = next(amaClient, "room:playerJoined");
    const esi = await joinRoom(roomCode, joinRoomBodySchema.parse({ displayName: "Esi" }));
    expect(await joined).toMatchObject({ playerId: esi.playerId, displayName: "Esi" });

    // Kofi connects, then his connection drops.
    const kofiClient = await connect({ ticket: ticketFor(kofi) });
    await join(kofiClient);
    const dropped = next(amaClient, "room:playerDisconnected");
    kofiClient.disconnect();
    expect(await dropped).toMatchObject({ playerId: kofi.playerId });

    // He comes back with a new ticket.
    const back = next(amaClient, "room:playerReconnected");
    const kofiAgain = await connect({ ticket: ticketFor(kofi) });
    const reply = await join(kofiAgain);
    expect(await back).toMatchObject({ playerId: kofi.playerId });
    const kofiSeen = reply.data.players.find((p: { id: string }) => p.id === kofi.playerId);
    expect(kofiSeen.connection).toBe("connected");
  });

  it("doesn't count a tab replaced by a newer one as a drop", async () => {
    const { ama, kofi, roomId } = await lobby();
    const amaClient = await connect({ ticket: ticketFor(ama) });
    await join(amaClient);
    const amaReceived = recorder(amaClient);
    const firstTab = await connect({ ticket: ticketFor(kofi) });
    await join(firstTab);
    const gone = new Promise((resolve) => firstTab.on("disconnect", resolve));

    const secondTab = await connect({ ticket: ticketFor(kofi) });
    await join(secondTab);
    await gone;
    await liveGames.idle();

    expect(amaReceived.map((m) => m.event)).not.toContain("room:playerDisconnected");
    const kofiNow = liveGames.getRoom(roomId)!.players.find((p) => p.id === kofi.playerId);
    expect(kofiNow?.connection).toBe("connected");
  });
});
