// Game events over real sockets (guide 5.3): game:start, answer:submit and game:end, each with an
// acknowledgement, and the messages that follow. Handlers only validate and call the engine.

import type { Socket as ClientSocket } from "socket.io-client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { liveGames } from "../modules/game-store/live-games.js";
import { useSocketServer } from "../test/socket-helpers.js";
import { logger } from "../utils/logger.js";

const server = useSocketServer();

// Everything a client receives, in order.
function recorder(client: ClientSocket) {
  const received: { event: string; payload: Record<string, unknown> }[] = [];
  client.onAny((event: string, payload: Record<string, unknown>) =>
    received.push({ event, payload }),
  );
  return {
    events: () => received.map((m) => m.event),
    last: (event: string) => received.findLast((m) => m.event === event)?.payload,
  };
}
const next = (client: ClientSocket, event: string) =>
  new Promise<Record<string, unknown>>((resolve) => client.once(event, resolve));

// Ama (host) and Kofi, both connected and in the room's channel.
async function bothHere() {
  const players = await server.lobby();
  const amaClient = await server.connect({ ticket: server.ticketFor(players.ama) });
  const kofiClient = await server.connect({ ticket: server.ticketFor(players.kofi) });
  await amaClient.emitWithAck("room:join");
  await kofiClient.emitWithAck("room:join");
  return { ...players, amaClient, kofiClient };
}

// The live question's options, read from the server's own state (a client never knows the answer).
function optionsNow(roomId: string) {
  const room = liveGames.getRoom(roomId)!;
  const live = room.questions[room.currentQuestionIndex]!;
  const right = live.snapshot.correctOptionId;
  const wrong = live.snapshot.options.find((o) => o.id !== right)!.id;
  return { questionId: live.id, right, wrong };
}

// question:new exactly: no key may be added, above all not the correct answer (G7).
const questionNewSchema = z.strictObject({
  questionId: z.uuid(),
  phase: z.enum(["main", "shootout"]),
  number: z.number().int().positive(),
  total: z.number().int().positive(),
  shootoutQuestion: z.number().int().positive().nullable(),
  text: z.string(),
  options: z
    .array(z.strictObject({ id: z.enum(["a", "b", "c", "d"]), text: z.string() }))
    .length(4),
  startedAt: z.number(),
  endsAt: z.number(),
  serverNow: z.number(),
  eligiblePlayerIds: z.array(z.uuid()),
  stateVersion: z.number().int(),
});

describe("game:start", () => {
  it("starts the game for the host: everyone gets game:started and a safe question:new", async () => {
    const { amaClient, kofiClient } = await bothHere();
    const kofiGotQuestion = next(kofiClient, "question:new");
    const started = next(kofiClient, "game:started");

    await expect(amaClient.emitWithAck("game:start")).resolves.toEqual({ ok: true, data: null });

    expect(await started).toMatchObject({ totalQuestions: 10 });
    const question = await kofiGotQuestion;
    expect(questionNewSchema.safeParse(question).success).toBe(true);
    expect(JSON.stringify(question)).not.toContain("correct");
  });

  it("refuses anyone but the host, and a game that has already started", async () => {
    const { amaClient, kofiClient } = await bothHere();

    await expect(kofiClient.emitWithAck("game:start")).resolves.toMatchObject({
      ok: false,
      code: "notHost",
    });
    await amaClient.emitWithAck("game:start");
    await expect(amaClient.emitWithAck("game:start")).resolves.toMatchObject({
      ok: false,
      code: "gameAlreadyStarted",
    });
  });
});

describe("answer:submit", () => {
  it("tells only the answering player how they did; everyone sees the close without the winner", async () => {
    const { ama, roomId, amaClient, kofiClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const kofi = recorder(kofiClient);
    const ama$ = recorder(amaClient);
    const { questionId, right, wrong } = optionsNow(roomId);

    // Kofi is wrong: locked out, and only he hears about it.
    await expect(
      kofiClient.emitWithAck("answer:submit", { questionId, optionId: wrong }),
    ).resolves.toEqual({ ok: true, data: null });
    // Ama is right: the question closes.
    const closed = next(kofiClient, "question:closed");
    await expect(
      amaClient.emitWithAck("answer:submit", { questionId, optionId: right }),
    ).resolves.toEqual({ ok: true, data: null });
    const close = await closed;

    expect(kofi.last("answer:feedback")).toEqual({ questionId, correct: false, lockedOut: true });
    expect(ama$.last("answer:feedback")).toEqual({ questionId, correct: true, lockedOut: false });
    expect(ama$.last("score:update")).toEqual({ score: 1, shootoutPoints: 0 });
    // Kofi never hears Ama's result or score, and the close doesn't name her (§24.1).
    expect(kofi.events().filter((e) => e === "answer:feedback")).toHaveLength(1);
    expect(kofi.events()).not.toContain("score:update");
    expect(JSON.stringify(close)).not.toContain(ama.playerId);
    expect(close).toMatchObject({ questionId, endReason: "correctAnswer", correctOptionId: right });
  });

  it("refuses an answer after the question has closed, and a second attempt", async () => {
    const { roomId, amaClient, kofiClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const { questionId, right, wrong } = optionsNow(roomId);

    await kofiClient.emitWithAck("answer:submit", { questionId, optionId: wrong });
    await expect(
      kofiClient.emitWithAck("answer:submit", { questionId, optionId: right }),
    ).resolves.toMatchObject({ ok: false, code: "alreadyAnswered" });

    await amaClient.emitWithAck("answer:submit", { questionId, optionId: right });
    await expect(
      amaClient.emitWithAck("answer:submit", { questionId, optionId: right }),
    ).resolves.toMatchObject({ ok: false, code: "questionClosed" });
  });

  it("refuses a payload that isn't exactly { questionId, optionId } with validationError", async () => {
    const { roomId, amaClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const { questionId, right } = optionsNow(roomId);

    for (const payload of [
      { questionId, optionId: "e" },
      { questionId: "not-a-uuid", optionId: right },
      { questionId, optionId: right, correct: true },
      "a",
      null,
    ]) {
      // One answer token refills every 500 ms (2 a second): stay under the rate limit.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await expect(amaClient.emitWithAck("answer:submit", payload)).resolves.toMatchObject({
        ok: false,
        code: "validationError",
      });
    }
    // None of them counted.
    expect(liveGames.getRoom(roomId)?.questions[0]?.attempts).toEqual({});
  });

  it("ignores an event sent without an acknowledgement, and keeps working", async () => {
    const { amaClient } = await bothHere();
    amaClient.emit("game:start");
    amaClient.emit("answer:submit", { nonsense: true });

    await expect(amaClient.emitWithAck("game:start")).resolves.toEqual({ ok: true, data: null });
  });
});

describe("game:end", () => {
  it("lets the host end the game: everyone goes straight to the results", async () => {
    const { ama, roomId, amaClient, kofiClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const { questionId, right } = optionsNow(roomId);
    await amaClient.emitWithAck("answer:submit", { questionId, optionId: right });
    const finished = next(kofiClient, "game:finished");

    await expect(kofiClient.emitWithAck("game:end")).resolves.toMatchObject({
      ok: false,
      code: "notHost",
    });
    await expect(amaClient.emitWithAck("game:end")).resolves.toEqual({ ok: true, data: null });

    expect(await finished).toMatchObject({
      endReason: "hostEnded",
      decidedBy: "score",
      winnerIds: [ama.playerId],
    });
  });
});

describe("stateVersion (G19)", () => {
  it("rises with every broadcast a player receives", async () => {
    const { roomId, amaClient, kofiClient } = await bothHere();
    const versions: number[] = [];
    kofiClient.onAny((_event: string, payload?: { stateVersion?: number }) => {
      if (typeof payload?.stateVersion === "number") versions.push(payload.stateVersion);
    });
    const finished = next(kofiClient, "game:finished");

    await amaClient.emitWithAck("game:start");
    const { questionId, right, wrong } = optionsNow(roomId);
    await kofiClient.emitWithAck("answer:submit", { questionId, optionId: wrong });
    await amaClient.emitWithAck("answer:submit", { questionId, optionId: right });
    await amaClient.emitWithAck("game:end");
    await finished;

    // game:started, question:new, question:closed, game:finished at least.
    expect(versions.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBeGreaterThan(versions[i - 1]!);
    }
  });
});

describe("abuse protection (G16, G28)", () => {
  it("throttles a flood of answers: 2 go through, the rest get rateLimited", async () => {
    const { roomId, amaClient, kofiClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const { questionId, wrong } = optionsNow(roomId);

    const replies = await Promise.all(
      Array.from({ length: 10 }, () =>
        kofiClient.emitWithAck("answer:submit", { questionId, optionId: wrong }),
      ),
    );

    // The first is a real (wrong) answer, the second is refused by the game, the rest by the limit.
    expect(replies.map((r) => (r.ok ? "ok" : r.code))).toEqual([
      "ok",
      "alreadyAnswered",
      ...Array(8).fill("rateLimited"),
    ]);
    // 8 refusals is not yet a repeat offender.
    expect(kofiClient.connected).toBe(true);
  });

  it("disconnects a socket that keeps flooding", async () => {
    const warned = vi.spyOn(logger, "warn");
    const { roomId, amaClient, kofiClient } = await bothHere();
    await amaClient.emitWithAck("game:start");
    const { questionId, wrong } = optionsNow(roomId);
    const dropped = new Promise((resolve) => kofiClient.on("disconnect", resolve));

    for (let i = 0; i < 20; i++) {
      kofiClient.emit("answer:submit", { questionId, optionId: wrong }, () => {});
    }

    expect(await dropped).toBe("io server disconnect");
    expect(warned).toHaveBeenCalledWith(
      expect.objectContaining({ roomId }),
      "socket disconnected for flooding",
    );
    warned.mockRestore();
  });

  it("logs every refused action with its reason, never the payload", async () => {
    const logged = vi.spyOn(logger, "info");
    const { kofi, roomId, amaClient, kofiClient } = await bothHere();

    await kofiClient.emitWithAck("game:start");
    await amaClient.emitWithAck("answer:submit", { questionId: "nope", optionId: "a" });

    expect(logged).toHaveBeenCalledWith(
      { roomId, playerId: kofi.playerId, event: "game:start", code: "notHost" },
      "action refused",
    );
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ event: "answer:submit", code: "validationError" }),
      "action refused",
    );
    expect(JSON.stringify(logged.mock.calls)).not.toContain('"nope"');
    logged.mockRestore();
  });
});
