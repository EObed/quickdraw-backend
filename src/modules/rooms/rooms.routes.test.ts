import express from "express";
import { pino } from "pino";
import { pinoHttp } from "pino-http";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { prisma } from "../../db/prisma.js";
import { CLIENT_IP_HEADER, PROXY_SECRET_HEADER, rateLimitIp } from "../../middleware/rate-limit.js";
import { nextIp, resetGameData } from "../../test/helpers.js";
import { TEST_ENV } from "../../test/test-env.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { LOG_REDACT, logger } from "../../utils/logger.js";
import { liveGames } from "../game-store/live-games.js";
import { hashGuestToken } from "../players/player-token.js";
import { pickRandomQuestions } from "../questions/questions.service.js";
import { socketTickets, TICKET_LIFETIME_MS } from "../players/socket-tickets.js";
import { generateRoomCode } from "./room-code.js";
import { roomsRouter } from "./rooms.routes.js";

// Wrap the real code generator so one test can force a clash. Every other test gets real random codes.
vi.mock("./room-code.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./room-code.js")>();
  return { generateRoomCode: vi.fn(original.generateRoomCode) };
});

// Each request gets its own fake IP so the rate limits never trip by accident.
const post = (url: string, body?: object) =>
  request(app).post(url).set("X-Forwarded-For", nextIp()).send(body);
const get = (url: string) => request(app).get(url).set("X-Forwarded-For", nextIp());

async function createRoom(body: object = {}) {
  const res = await post("/api/rooms", { displayName: "Ama", ...body });
  expect(res.status).toBe(201);
  return res.body.data as { roomCode: string; playerId: string; token: string };
}

async function scienceCategory() {
  const category = await prisma.category.findUniqueOrThrow({ where: { name: "Science" } });
  return { id: category.id };
}

beforeEach(async () => {
  await resetGameData();
  vi.mocked(generateRoomCode).mockClear();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("POST /api/rooms", () => {
  it("creates a room with default settings and the host", async () => {
    const { roomCode, playerId, token } = await createRoom();

    expect(roomCode).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    const room = await prisma.gameRoom.findUniqueOrThrow({
      where: { code: roomCode },
      include: { players: true },
    });
    expect(room).toMatchObject({
      status: "waiting",
      categoryId: null,
      questionCount: 10,
      questionDurationSec: 20,
      revealDurationSec: 4,
      maxPlayers: 12,
      hostPlayerId: playerId,
    });
    expect(room.players).toHaveLength(1);
    expect(room.players[0]).toMatchObject({ id: playerId, displayName: "Ama", isHost: true });
    expect(token).toHaveLength(43);
  });

  it("makes the host a player by default, or a spectator if they choose", async () => {
    const playing = await createRoom();
    const watching = await createRoom({ displayName: "Big Screen", hostRole: "spectator" });

    const roleOf = async (playerId: string) =>
      (await prisma.gamePlayer.findUniqueOrThrow({ where: { id: playerId } })).role;
    expect(await roleOf(playing.playerId)).toBe("player");
    expect(await roleOf(watching.playerId)).toBe("spectator");

    const lobby = await get(`/api/rooms/${watching.roomCode}`);
    expect(lobby.body.data.players[0]).toMatchObject({ isHost: true, role: "spectator" });
  });

  it("stores only the token hash, never the raw token", async () => {
    const { roomCode, token } = await createRoom();

    const room = await prisma.gameRoom.findUniqueOrThrow({
      where: { code: roomCode },
      include: { players: true },
    });
    expect(room.players[0]!.tokenHash).toBe(hashGuestToken(token));
    expect(JSON.stringify(room)).not.toContain(token);
  });

  it.each([
    ["no display name", {}],
    ["an empty display name", { displayName: "   " }],
    ["a question count not in the list", { displayName: "Ama", questionCount: 12 }],
    ["a duration out of range", { displayName: "Ama", questionDurationSec: 5 }],
    ["an unknown field", { displayName: "Ama", isHost: true }],
    ["an unknown host role", { displayName: "Ama", hostRole: "referee" }],
    [
      "an unknown category",
      { displayName: "Ama", categoryId: "00000000-0000-4000-8000-000000000000" },
    ],
  ])("rejects %s with 422 validationError", async (_label, body) => {
    const res = await post("/api/rooms", body);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, code: "validationError" });
  });

  it("rejects broken JSON with 400 badRequest", async () => {
    const res = await request(app)
      .post("/api/rooms")
      .set("X-Forwarded-For", nextIp())
      .set("Content-Type", "application/json")
      .send('{"displayName":');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ ok: false, code: "badRequest" });
  });

  it("rejects a game the category is too small for with 409 notEnoughQuestions", async () => {
    // A made-up category with 3 questions, far fewer than 30 + the 2-question shootout reserve.
    // The real categories all hold hundreds, so the test brings its own small one.
    const tiny = await prisma.category.create({
      data: {
        name: "Rooms Test Tiny",
        description: "Too small for a game.",
        questions: {
          create: [1, 2, 3].map((n) => ({
            seedKey: `roomstest-tiny-${n}`,
            text: `Tiny question ${n}?`,
            difficulty: "easy",
            explanation: "For the rooms tests.",
            options: {
              create: [
                { text: "Right", isCorrect: true },
                { text: "Wrong A", isCorrect: false },
                { text: "Wrong B", isCorrect: false },
                { text: "Wrong C", isCorrect: false },
              ],
            },
          })),
        },
      },
    });
    try {
      const res = await post("/api/rooms", {
        displayName: "Ama",
        categoryId: tiny.id,
        questionCount: 30,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("notEnoughQuestions");
      expect(res.body.message).toContain("3 available");
    } finally {
      // Options go with their questions (onDelete: Cascade).
      await prisma.question.deleteMany({ where: { categoryId: tiny.id } });
      await prisma.category.delete({ where: { id: tiny.id } });
    }
  });

  it("tries a new code when the first one is already taken", async () => {
    const existing = await createRoom();
    vi.mocked(generateRoomCode).mockReturnValueOnce(existing.roomCode);

    const second = await createRoom({ displayName: "Kofi" });
    expect(second.roomCode).not.toBe(existing.roomCode);
    expect(generateRoomCode).toHaveBeenCalledTimes(3); // 1 for the first room, 2 for the second
  });

  it("gives up with 500 after 5 clashing codes in a row", async () => {
    const existing = await createRoom();
    vi.mocked(generateRoomCode).mockReturnValue(existing.roomCode);

    // This 500 is expected, so hide its error log to keep the test output readable.
    const previousLevel = logger.level;
    logger.level = "silent";
    const res = await post("/api/rooms", { displayName: "Kofi" });
    logger.level = previousLevel;
    vi.mocked(generateRoomCode).mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("internalError");
  });
});

describe("POST /api/rooms/:code/join", () => {
  it("adds a player with the next join order, accepting a lower-case code", async () => {
    const { roomCode } = await createRoom();

    const res = await post(`/api/rooms/${roomCode.toLowerCase()}/join`, { displayName: "Kofi" });
    expect(res.status).toBe(201);
    expect(res.body.data.roomCode).toBe(roomCode);

    const player = await prisma.gamePlayer.findUniqueOrThrow({
      where: { id: res.body.data.playerId },
    });
    expect(player).toMatchObject({ displayName: "Kofi", isHost: false, joinOrder: 2 });
    expect(player.tokenHash).toBe(hashGuestToken(res.body.data.token));
  });

  it("rejects a name already in the room, ignoring case and spaces, with 409 nameTaken", async () => {
    const { roomCode } = await createRoom();

    const res = await post(`/api/rooms/${roomCode}/join`, { displayName: "  AMA " });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("nameTaken");
  });

  it("rejects a player when the room is full with 409 roomFull", async () => {
    const { roomCode } = await createRoom({ maxPlayers: 2 });
    expect((await post(`/api/rooms/${roomCode}/join`, { displayName: "Kofi" })).status).toBe(201);

    const res = await post(`/api/rooms/${roomCode}/join`, { displayName: "Esi" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("roomFull");
  });

  it("doesn't give a spectating host a player seat", async () => {
    const { roomCode } = await createRoom({ maxPlayers: 2, hostRole: "spectator" });
    expect((await post(`/api/rooms/${roomCode}/join`, { displayName: "Kofi" })).status).toBe(201);
    expect((await post(`/api/rooms/${roomCode}/join`, { displayName: "Esi" })).status).toBe(201);

    const res = await post(`/api/rooms/${roomCode}/join`, { displayName: "Yaw" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("roomFull");
  });

  it("rejects joining a game that has started with 409 gameAlreadyStarted", async () => {
    const { roomCode } = await createRoom();
    await prisma.gameRoom.update({ where: { code: roomCode }, data: { status: "inProgress" } });

    const res = await post(`/api/rooms/${roomCode}/join`, { displayName: "Kofi" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("gameAlreadyStarted");
  });

  it.each([
    ["an unknown code", "ZZZZZZ"],
    ["a code that can't exist", "hello!"],
  ])("returns 404 roomNotFound for %s", async (_label, code) => {
    const res = await post(`/api/rooms/${code}/join`, { displayName: "Kofi" });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("roomNotFound");
  });

  it("rejects an invalid name with 422 validationError", async () => {
    const { roomCode } = await createRoom();

    const res = await post(`/api/rooms/${roomCode}/join`, { displayName: "<script>" });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("validationError");
  });

  it("lets exactly one of 10 simultaneous players take the last seat", async () => {
    const { roomCode } = await createRoom({ maxPlayers: 2 });

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        post(`/api/rooms/${roomCode}/join`, { displayName: `Racer ${i}` }),
      ),
    );
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([201, ...Array<number>(9).fill(409)]);
    expect(await prisma.gamePlayer.count({ where: { room: { code: roomCode } } })).toBe(2);
  });
});

describe("GET /api/rooms/:code", () => {
  it("returns safe lobby details with players in join order", async () => {
    const science = await scienceCategory();
    const host = await createRoom({ categoryId: science.id });
    const kofi = (await post(`/api/rooms/${host.roomCode}/join`, { displayName: "Kofi" })).body
      .data;

    const res = await get(`/api/rooms/${host.roomCode}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      roomCode: host.roomCode,
      status: "waiting",
      categoryId: science.id,
      categoryName: "Science",
      questionCount: 10,
      questionDurationSec: 20,
      revealDurationSec: 4,
      maxPlayers: 12,
      gameNumber: 1,
      hostPlayerId: host.playerId,
      players: [
        {
          id: host.playerId,
          displayName: "Ama",
          isHost: true,
          role: "player",
          connectionStatus: "connected",
          wins: 0,
        },
        {
          id: kofi.playerId,
          displayName: "Kofi",
          isHost: false,
          role: "player",
          connectionStatus: "connected",
          wins: 0,
        },
      ],
    });
  });

  it("never includes tokens, token hashes or scores", async () => {
    const { roomCode, token } = await createRoom();

    const body = JSON.stringify((await get(`/api/rooms/${roomCode}`)).body);
    expect(body).not.toContain(token);
    expect(body).not.toContain("tokenHash");
    expect(body).not.toContain("score");
  });

  it("returns 404 roomNotFound for a closed room", async () => {
    const { roomCode } = await createRoom();
    await prisma.gameRoom.update({ where: { code: roomCode }, data: { status: "closed" } });

    const res = await get(`/api/rooms/${roomCode}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("roomNotFound");
  });
});

describe("rate limits (one IP per test)", () => {
  it("allows 10 rooms per hour, then replies 429 rateLimited", async () => {
    const send = () =>
      request(app)
        .post("/api/rooms")
        .set("X-Forwarded-For", "192.0.2.1")
        .send({ displayName: "Ama" });
    for (let i = 0; i < 10; i++) expect((await send()).status).toBe(201);

    const res = await send();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ ok: false, code: "rateLimited" });
  });

  it("allows 30 joins per 10 minutes, counting failed ones", async () => {
    const send = () =>
      request(app)
        .post("/api/rooms/ZZZZZZ/join")
        .set("X-Forwarded-For", "192.0.2.2")
        .send({ displayName: "Guesser" });
    for (let i = 0; i < 30; i++) expect((await send()).status).toBe(404);

    expect((await send()).status).toBe(429);
  });

  it("allows 60 lobby checks per minute", async () => {
    const send = () => request(app).get("/api/rooms/ZZZZZZ").set("X-Forwarded-For", "192.0.2.3");
    for (let i = 0; i < 60; i++) expect((await send()).status).toBe(404);

    expect((await send()).status).toBe(429);
  });
});

describe("security review fixes (7c)", () => {
  it("allows 60 socket-ticket requests per minute per IP, counting bad tokens", async () => {
    const send = () =>
      request(app)
        .post("/api/rooms/ZZZZZZ/socket-ticket")
        .set("X-Forwarded-For", "192.0.2.4")
        .set("Authorization", `Bearer ${"x".repeat(43)}`);
    for (let i = 0; i < 60; i++) expect((await send()).status).toBe(401);

    expect((await send()).status).toBe(429);
  });

  it("allows 60 category lists per minute per IP", async () => {
    const send = () => request(app).get("/api/categories").set("X-Forwarded-For", "192.0.2.5");
    for (let i = 0; i < 60; i++) expect((await send()).status).toBe(200);

    expect((await send()).status).toBe(429);
  });

  it("doesn't say which framework it runs on", async () => {
    const res = await get("/api/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("rate limits behind the Next.js server", () => {
  // Every request comes from the same server IP, like the Next.js server calling for its players.
  const SERVER_IP = "192.0.2.50";
  const viaFrontend = (playerIp: string, secret = TEST_ENV.FRONTEND_PROXY_SECRET) =>
    request(app)
      .get("/api/rooms/ZZZZZZ")
      .set("X-Forwarded-For", SERVER_IP)
      .set(PROXY_SECRET_HEADER, secret)
      .set(CLIENT_IP_HEADER, playerIp);

  it("counts each forwarded player separately when the secret matches", async () => {
    for (let i = 0; i < 60; i++) expect((await viaFrontend("198.51.100.1")).status).toBe(404);
    expect((await viaFrontend("198.51.100.1")).status).toBe(429);

    // A second player behind the same server still has their full allowance.
    expect((await viaFrontend("198.51.100.2")).status).toBe(404);
  });

  it("ignores a forwarded IP sent with the wrong secret", async () => {
    const wrongSecret = "x".repeat(TEST_ENV.FRONTEND_PROXY_SECRET.length);
    // A different made-up player IP each time: if it were trusted, none of these would ever be limited.
    for (let i = 0; i < 60; i++) {
      expect((await viaFrontend(`198.51.100.${100 + i}`, wrongSecret)).status).toBe(404);
    }
    expect((await viaFrontend("198.51.100.200", wrongSecret)).status).toBe(429);
  });

  it("ignores a forwarded value that isn't an IP address", () => {
    const req = {
      get: (name: string) =>
        ({
          [PROXY_SECRET_HEADER]: TEST_ENV.FRONTEND_PROXY_SECRET,
          [CLIENT_IP_HEADER]: "not-an-ip",
        })[name],
      ip: "192.0.2.60",
    };
    expect(rateLimitIp(req as unknown as Parameters<typeof rateLimitIp>[0])).toBe("192.0.2.60");
  });
});

describe("POST /api/rooms/:code/socket-ticket", () => {
  const ticketFor = (code: string, token?: string, ip = nextIp()) => {
    const req = request(app).post(`/api/rooms/${code}/socket-ticket`).set("X-Forwarded-For", ip);
    return token === undefined ? req : req.set("Authorization", `Bearer ${token}`);
  };

  it("swaps a valid token for a 60-second ticket bound to that player and room", async () => {
    const ama = await createRoom();
    const before = Date.now();

    const res = await ticketFor(ama.roomCode, ama.token);

    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(["expiresAt", "ticket"]);
    expect(res.body.data.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body.data.expiresAt).toBeGreaterThanOrEqual(before + TICKET_LIFETIME_MS);
    expect(res.body.data.expiresAt).toBeLessThanOrEqual(Date.now() + TICKET_LIFETIME_MS);
    expect(socketTickets.redeem(res.body.data.ticket)).toEqual({
      playerId: ama.playerId,
      roomCode: ama.roomCode,
    });
  });

  it("works for a spectating host and in a game that has finished", async () => {
    const host = await createRoom({ hostRole: "spectator" });
    expect((await ticketFor(host.roomCode, host.token)).status).toBe(200);

    await prisma.gameRoom.update({ where: { code: host.roomCode }, data: { status: "finished" } });
    expect((await ticketFor(host.roomCode, host.token)).status).toBe(200);
  });

  it("replies 401 unauthorized without a valid token for this room, or after leaving", async () => {
    const ama = await createRoom();
    const other = await createRoom();
    const kofi = (await post(`/api/rooms/${ama.roomCode}/join`, { displayName: "Kofi" })).body.data;
    await prisma.gamePlayer.update({ where: { id: kofi.playerId }, data: { status: "left" } });

    for (const token of [undefined, "x".repeat(43), other.token, kofi.token]) {
      const res = await ticketFor(ama.roomCode, token);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ ok: false, code: "unauthorized" });
    }
  });

  it("replies 404 roomNotFound for an unknown, impossible or closed room", async () => {
    const ama = await createRoom();
    const other = await createRoom();
    await prisma.gameRoom.update({ where: { code: other.roomCode }, data: { status: "closed" } });

    for (const code of ["ZZZZZZ", "not-a-code", other.roomCode]) {
      const res = await ticketFor(code, ama.token);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ ok: false, code: "roomNotFound" });
    }
  });

  it("allows 30 tickets per minute per player, wherever they come from", async () => {
    const ama = await createRoom();
    const kofi = (await post(`/api/rooms/${ama.roomCode}/join`, { displayName: "Kofi" })).body.data;
    for (let i = 0; i < 30; i++)
      expect((await ticketFor(ama.roomCode, ama.token)).status).toBe(200);

    const res = await ticketFor(ama.roomCode, ama.token);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ ok: false, code: "rateLimited" });
    // Another player in the same room still has their full allowance.
    expect((await ticketFor(ama.roomCode, kofi.token)).status).toBe(200);
  });

  it("never writes the ticket or the token to the logs", async () => {
    // The real route and the real redact settings, logging everything into memory.
    const lines: string[] = [];
    const memoryLogger = pino(
      { level: "trace", redact: LOG_REDACT },
      { write: (line: string) => lines.push(line) },
    );
    const loggedApp = express();
    loggedApp.use(pinoHttp({ logger: memoryLogger }));
    loggedApp.use("/api", roomsRouter);
    loggedApp.use(errorHandler);
    const ama = await createRoom();

    const res = await request(loggedApp)
      .post(`/api/rooms/${ama.roomCode}/socket-ticket`)
      .set("Authorization", `Bearer ${ama.token}`);
    expect(res.status).toBe(200);
    // Even if a ticket is ever logged by mistake, the redact settings hide it.
    memoryLogger.info({ ticket: res.body.data.ticket, data: { ticket: res.body.data.ticket } });

    const logs = lines.join("");
    expect(lines.length).toBeGreaterThan(1);
    expect(logs).not.toContain(res.body.data.ticket);
    expect(logs).not.toContain(ama.token);
  });
});

describe("GET /api/rooms/:code/results (G17)", () => {
  const resultsFor = (code: string, token?: string) => {
    const req = get(`/api/rooms/${code}/results`);
    return token === undefined ? req : req.set("Authorization", `Bearer ${token}`);
  };

  // Ama (host) and Kofi play: Kofi answers the first question, then Ama ends the game.
  async function finishedGame() {
    const ama = await createRoom();
    const kofi = (await post(`/api/rooms/${ama.roomCode}/join`, { displayName: "Kofi" })).body.data;
    const { id: roomId } = await prisma.gameRoom.findUniqueOrThrow({
      where: { code: ama.roomCode },
    });
    await liveGames.start(roomId, ama.playerId, (settings, limit) =>
      pickRandomQuestions({ categoryId: settings.categoryId, limit }),
    );
    const room = liveGames.getRoom(roomId)!;
    const live = room.questions[0]!;
    await liveGames.dispatch(roomId, {
      type: "submitAnswer",
      playerId: kofi.playerId,
      questionId: live.id,
      optionId: live.snapshot.correctOptionId,
    });
    return { ama, kofi, roomId };
  }
  const endGame = (roomId: string, hostId: string) =>
    liveGames.dispatch(roomId, { type: "endGame", playerId: hostId });

  it("gives a player of a finished game the final results", async () => {
    const { ama, kofi, roomId } = await finishedGame();
    await endGame(roomId, ama.playerId);

    const res = await resultsFor(ama.roomCode, kofi.token);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      roomCode: ama.roomCode,
      endReason: "hostEnded",
      decidedBy: "score",
      winnerIds: [kofi.playerId],
      standings: [
        { playerId: kofi.playerId, displayName: "Kofi", score: 1, status: "active", wins: 1 },
        { playerId: ama.playerId, displayName: "Ama", score: 0, status: "active", wins: 0 },
      ],
      shootout: null,
    });
  });

  it("still gives the results to a player who left during the game", async () => {
    const { ama, kofi, roomId } = await finishedGame();
    await liveGames.dispatch(roomId, { type: "leave", playerId: kofi.playerId });
    await endGame(roomId, ama.playerId);

    const res = await resultsFor(ama.roomCode, kofi.token);

    // He is in the results with his point, marked left (and can't win).
    expect(res.status).toBe(200);
    expect(res.body.data.standings).toContainEqual(
      expect.objectContaining({ playerId: kofi.playerId, status: "left" }),
    );
  });

  it("answers exactly like an unknown room for anyone else, and before the game has finished", async () => {
    const { ama, roomId } = await finishedGame();
    // Another finished game: its players may see their own results, but not these.
    const other = await finishedGame();
    await endGame(other.roomId, other.ama.playerId);
    const unknown = await resultsFor("ZZZZZZ", ama.token);

    // Still in progress.
    const replies = [await resultsFor(ama.roomCode, ama.token)];
    await endGame(roomId, ama.playerId);
    replies.push(
      await resultsFor(ama.roomCode),
      await resultsFor(ama.roomCode, "x".repeat(43)),
      await resultsFor(ama.roomCode, other.kofi.token),
      await resultsFor("not-a-code", ama.token),
    );

    expect(unknown.status).toBe(404);
    for (const res of replies) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(unknown.body);
    }
  });
});
