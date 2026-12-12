// Load smoke test (guide Phase 7): `pnpm load [--rooms 10] [--bots 8] [--rounds 3]`.
// Starts the real server (REST + Socket.IO) inside this process, then plays rounds of games with bots,
// all rooms at once. After each round it lets everything settle, runs the cleanup sweep and the garbage
// collector, and records the memory still in use. Passes when nothing logged an error and memory
// stays flat from round to round (decided 2026-12-12). Uses the database in .env; its rooms are
// deleted at the end.

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import "dotenv/config";

// This server's own proxy secret, so every bot counts as its own player for the rate limits. Set
// before the app is loaded, because the environment is read once at startup.
process.env.FRONTEND_PROXY_SECRET = randomBytes(32).toString("base64url");

const { values } = parseArgs({
  options: {
    rooms: { type: "string", default: "10" },
    bots: { type: "string", default: "8" },
    rounds: { type: "string", default: "3" },
  },
});
const ROOMS = Number(values.rooms);
const BOTS = Number(values.bots);
const ROUNDS = Number(values.rounds);
// Memory may wobble a little between rounds; more than this after the first round counts as a leak.
const ALLOWED_GROWTH_MB = 5;

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) {
  console.error("✗ Run this with `pnpm load` (it needs node --expose-gc).");
  process.exit(1);
}

const { app } = await import("../app.js");
const { prisma } = await import("../db/prisma.js");
const { liveGames, setDelivery } = await import("../modules/game-store/live-games.js");
const { createSocketServer } = await import("../sockets/socket-server.js");
const { logger, setErrorReporter } = await import("../utils/logger.js");
const { runBotGame } = await import("./bots/bot-game.js");

// Only warnings and errors from the server, so the results stay readable.
logger.level = "warn";
// Every error the server logs is counted (the same hook Sentry uses).
const errors: string[] = [];
setErrorReporter((error, { message }) => {
  errors.push(`${message ?? "error"}: ${error instanceof Error ? error.message : String(error)}`);
});

const httpServer = createServer(app);
const sockets = createSocketServer(httpServer);
setDelivery(sockets.deliver);
await new Promise<void>((resolve) => httpServer.listen(0, resolve));
const url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;

const mb = (bytes: number) => bytes / 1024 / 1024;
// Memory still in use once everything that can be freed has been.
async function settledHeapMb(): Promise<number> {
  await liveGames.idle();
  await liveGames.cleanup();
  for (let i = 0; i < 3; i++) {
    gc!();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return mb(process.memoryUsage().heapUsed);
}

console.log(`Load test: ${ROUNDS} rounds of ${ROOMS} rooms × ${BOTS} bots, all rooms at once.`);
const before = await settledHeapMb();
console.log(`Memory before: ${before.toFixed(1)} MB\n`);

const roomCodes: string[] = [];
const heaps: number[] = [];
let failedGames = 0;

for (let round = 1; round <= ROUNDS; round++) {
  const started = Date.now();
  const results = await Promise.allSettled(
    Array.from({ length: ROOMS }, () =>
      runBotGame({
        url,
        bots: BOTS,
        proxySecret: process.env.FRONTEND_PROXY_SECRET,
        timeoutMs: 5 * 60_000,
      }),
    ),
  );
  let shootouts = 0;
  for (const result of results) {
    if (result.status === "fulfilled") {
      roomCodes.push(result.value.roomCode);
      if (result.value.shootout) shootouts++;
    } else {
      failedGames++;
      errors.push(`a game failed: ${String(result.reason)}`);
    }
  }
  const finished = results.filter((r) => r.status === "fulfilled").length;
  const heap = await settledHeapMb();
  heaps.push(heap);
  console.log(
    `Round ${round}: ${finished}/${ROOMS} games finished (${shootouts} with a shootout) in ` +
      `${Math.round((Date.now() - started) / 1000)} s · memory ${heap.toFixed(1)} MB · ` +
      `timers ${liveGames.timerCount} · sockets ${sockets.io.engine.clientsCount}`,
  );
}

// Tidy up: stop the server and delete this run's rooms (players, questions and answers go with them).
liveGames.stop();
await sockets.io.close();
const { count } = await prisma.gameRoom.deleteMany({ where: { code: { in: roomCodes } } });
await prisma.$disconnect();

const growth = heaps.at(-1)! - heaps[0]!;
console.log(
  `\nMemory after round 1: ${heaps[0]!.toFixed(1)} MB, after the last: ${heaps.at(-1)!.toFixed(1)} MB (${growth >= 0 ? "+" : ""}${growth.toFixed(1)} MB)`,
);
console.log(`Deleted ${count} test rooms.`);

const leaking = ROUNDS > 1 && growth > ALLOWED_GROWTH_MB;
if (errors.length === 0 && !leaking && failedGames === 0) {
  console.log("✓ No errors, and memory stayed flat.");
} else {
  for (const error of errors.slice(0, 20)) console.error(`✗ ${error}`);
  if (errors.length > 20) console.error(`  … and ${errors.length - 20} more`);
  if (leaking) console.error(`✗ Memory grew by more than ${ALLOWED_GROWTH_MB} MB.`);
  process.exitCode = 1;
}
