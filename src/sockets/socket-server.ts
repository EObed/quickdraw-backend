// The Socket.IO server (guide §8). Typed from the shared event lists. Every socket passes the ticket
// check first; after that each player has at most one live socket (G15). Handlers stay thin: they
// call the GameManager and pass its answer back; the rules live in the engine.

import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { env } from "../config/env.js";
import { liveGames } from "../modules/game-store/live-games.js";
import { buildRoomView } from "../modules/games/game.engine.js";
import type { GameManager, GameManagerOptions } from "../modules/games/game.manager.js";
import type { EngineResult } from "../modules/games/game.types.js";
import { socketTickets, type SocketTicketStore } from "../modules/players/socket-tickets.js";
import {
  checkEnoughQuestions,
  pickRandomQuestions,
} from "../modules/questions/questions.service.js";
import { DEFAULT_ERROR_MESSAGES, type ErrorCode, type ErrorResponse } from "../shared/errors.js";
import {
  answerSubmitSchema,
  type ClientToServerEvents,
  type ServerToClientEvents,
} from "../shared/events.js";
import { rematchSettingsSchema } from "../shared/rooms.js";
import { logger } from "../utils/logger.js";
import { SocketLimiter } from "./socket-limits.js";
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

// Each live room's Socket.IO room (README Decisions), e.g. room:K7QX2M.
export const channelOf = (roomCode: string) => `room:${roomCode}`;

const failure = (code: ErrorCode, message?: string): ErrorResponse => ({
  ok: false,
  code,
  message: message ?? DEFAULT_ERROR_MESSAGES[code],
});

export function createSocketServer(
  httpServer: HttpServer,
  {
    tickets = socketTickets,
    games = liveGames,
  }: { tickets?: SocketTicketStore; games?: GameManager } = {},
): { io: GameServer; deliver: GameManagerOptions["deliver"] } {
  const io: GameServer = new Server(httpServer, {
    cors: { origin: env.FRONTEND_ORIGIN },
    maxHttpBufferSize: 10_000,
  });
  io.use(ticketAuth(tickets));

  // Each player's live socket. A new one replaces the old (G15: the newest tab wins), which is told
  // why and dropped, so one player never answers from two places.
  const liveSockets = new Map<string, GameSocket>();

  io.on("connection", (socket) => {
    const { playerId, roomId, roomCode } = socket.data;
    // The new socket is the live one first; then the old one is told and dropped.
    const old = liveSockets.get(playerId);
    liveSockets.set(playerId, socket);
    if (old) {
      old.emit("session:replaced");
      old.disconnect(true);
    }
    logger.debug({ socketId: socket.id, playerId }, "socket connected");

    // Every refused action is logged with its reason, for "my answer didn't count" (G28). Never the
    // payload.
    const refuse = (event: string, code: ErrorCode, message?: string): ErrorResponse => {
      logger.info({ roomId, playerId, event, code }, "action refused");
      return failure(code, message);
    };
    // The reply for an action whose results arrive as broadcasts: just ok, or the refusal.
    const reply = (event: string, result: EngineResult) =>
      result.ok ? ({ ok: true, data: null } as const) : refuse(event, result.code, result.message);

    // Runs a handler's work. Socket.IO doesn't catch a failed async handler, and Node exits on an
    // uncaught failure, so one bad event could end every game on the server. Anything unexpected is
    // logged and this player alone gets internalError.
    const guard = async (event: string, ack: unknown, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        logger.error({ err: error, roomId, playerId, event }, "socket handler failed");
        if (typeof ack === "function") ack(failure("internalError"));
      }
    };

    // Rate limits (G16), before any handler runs. A refused event gets rateLimited; a repeat
    // offender is disconnected.
    const limiter = new SocketLimiter();
    socket.use(([event, ...args], next) => {
      const verdict = limiter.check(event);
      if (verdict === "ok") return next();
      const ack = args.at(-1);
      const refusal = refuse(event, "rateLimited");
      if (typeof ack === "function") ack(refusal);
      if (verdict === "offender") {
        logger.warn({ roomId, playerId }, "socket disconnected for flooding");
        socket.disconnect(true);
      }
    });

    // The player is here: join the room's channel, mark them connected (decided 2026-12-12: on
    // room:join, not on connect) and reply with the full room state. Sent again after every reconnect.
    socket.on("room:join", (ack) =>
      guard("room:join", ack, async () => {
        if (typeof ack !== "function") return;
        await socket.join(channelOf(roomCode));
        const result = await games.dispatch(roomId, { type: "playerReconnected", playerId });
        if (!result.ok) return ack(refuse("room:join", result.code, result.message));
        const view = buildRoomView(result.state, playerId, Date.now());
        // Not in the live game. Can't happen after the ticket check, but never send an empty state.
        if (!view) return ack(refuse("room:join", "unauthorized"));
        ack({ ok: true, data: view });
      }),
    );

    // Leaving on purpose (G2): the engine removes them from a lobby or marks them left in a game.
    // After the reply the socket is dropped (decided 2026-12-12): a player who left can't come back.
    socket.on("room:leave", (ack) =>
      guard("room:leave", ack, async () => {
        if (typeof ack !== "function") return;
        const result = await games.dispatch(roomId, { type: "leave", playerId });
        ack(reply("room:leave", result));
        // The disconnect that follows changes nothing: the engine ignores it for a player who left.
        if (result.ok) socket.disconnect(true);
      }),
    );

    // ─── Game events (5.3): authenticate (the ticket did) → validate → engine → reply ───

    // Host only. The questions are picked in the room's queue, after the engine's checks.
    socket.on("game:start", (ack) =>
      guard("game:start", ack, async () => {
        if (typeof ack !== "function") return;
        const result = await games.start(roomId, playerId, (settings, limit) =>
          pickRandomQuestions({ categoryId: settings.categoryId, limit }),
        );
        ack(reply("game:start", result));
      }),
    );

    // Host only. Players go straight to the results.
    socket.on("game:end", (ack) =>
      guard("game:end", ack, async () => {
        if (typeof ack !== "function") return;
        ack(reply("game:end", await games.dispatch(roomId, { type: "endGame", playerId })));
      }),
    );

    // Host only, once the game has finished: back to the lobby for another game with these settings
    // (missing ones stay the same). Everyone then gets room:state.
    socket.on("game:rematch", (payload, ack) =>
      guard("game:rematch", ack, async () => {
        if (typeof ack !== "function") return;
        const parsed = rematchSettingsSchema.safeParse(payload);
        if (!parsed.success) return ack(refuse("game:rematch", "validationError"));
        const result = await games.rematch(roomId, playerId, parsed.data, (settings) =>
          checkEnoughQuestions(settings.categoryId, settings.questionCount),
        );
        ack(reply("game:rematch", result));
      }),
    );

    // The result arrives as answer:feedback (to this player) and question:closed (to everyone).
    socket.on("answer:submit", (payload, ack) =>
      guard("answer:submit", ack, async () => {
        if (typeof ack !== "function") return;
        const parsed = answerSubmitSchema.safeParse(payload);
        if (!parsed.success) return ack(refuse("answer:submit", "validationError"));
        const result = await games.dispatch(roomId, {
          type: "submitAnswer",
          playerId,
          ...parsed.data,
        });
        ack(reply("answer:submit", result));
      }),
    );

    socket.on("disconnect", () => {
      // A replaced socket must not remove the one that replaced it (its disconnect fires after the
      // new one is recorded), and the player hasn't gone: their new tab is still here.
      if (liveSockets.get(playerId) !== socket) return;
      liveSockets.delete(playerId);
      games.dispatch(roomId, { type: "playerDisconnected", playerId }).catch((error: unknown) => {
        logger.error({ err: error, roomId, playerId }, "marking a player disconnected failed");
      });
    });
  });

  // Sends the GameManager's messages: to everyone in the room's channel, to one player's live socket,
  // or to each player their own room state.
  const deliver: GameManagerOptions["deliver"] = (roomId, message) => {
    if (message.type === "pushRoomState") {
      const state = games.getRoom(roomId);
      for (const player of state?.players ?? []) {
        const view = buildRoomView(state!, player.id, Date.now());
        if (view) liveSockets.get(player.id)?.emit("room:state", view);
      }
      return;
    }
    // TypeScript can't pair a union of events with their payloads by itself; the engine's typed
    // effects already make sure each event comes with its own payload.
    const send = (target: object) =>
      (target as { emit: (event: string, payload: unknown) => unknown }).emit(
        message.event,
        message.payload,
      );
    if (message.type === "send") {
      const socket = liveSockets.get(message.playerId);
      if (socket) send(socket);
      return;
    }
    const code = games.getRoom(roomId)?.code;
    if (code) send(io.to(channelOf(code)));
  };

  return { io, deliver };
}
