import express from "express";
import request from "supertest";
import { pinoHttp } from "pino-http";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../app.js";
import { prisma } from "../db/prisma.js";
import { nextIp, resetGameData } from "../test/helpers.js";
import { logger } from "../utils/logger.js";
import { errorHandler } from "./error-handler.js";
import { requirePlayer } from "./require-player.js";

// No real route needs a token yet, so this small app has one protected route that echoes req.player.
const testApp = express();
// Like the real app: the error handler logs through req.log, which pino-http adds.
testApp.use(pinoHttp({ logger }));
testApp.get("/whoami", requirePlayer, (req, res) => {
  res.json({ ok: true, data: req.player });
});
testApp.use(errorHandler);

const whoami = (authorization?: string) => {
  const req = request(testApp).get("/whoami");
  return authorization === undefined ? req : req.set("Authorization", authorization);
};

beforeEach(async () => {
  await resetGameData();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("requirePlayer", () => {
  it("finds the player from a valid bearer token", async () => {
    const created = await request(app)
      .post("/api/rooms")
      .set("X-Forwarded-For", nextIp())
      .send({ displayName: "Ama" });
    const { roomCode, playerId, token } = created.body.data;

    const res = await whoami(`Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      id: playerId,
      roomId: expect.any(String),
      roomCode,
      isHost: true,
      status: "active",
    });
  });

  it.each([
    ["no Authorization header", undefined],
    ["a different scheme", "Token abc"],
    ["a malformed token", "Bearer abc"],
    ["a well-formed token nobody has", `Bearer ${"x".repeat(43)}`],
  ])("replies 401 unauthorized for %s", async (_label, authorization) => {
    const res = await whoami(authorization);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ ok: false, code: "unauthorized" });
  });
});
