// Bots that play QuickDraw the way the frontend does (guide 5.5): REST to create or join a room and
// to get socket tickets, then Socket.IO to play with random answers. Used by `pnpm bots` against a
// running server, and by a test against an in-process one.

import { io, type Socket } from "socket.io-client";
import type { ApiResponse, SocketTicketData } from "../../shared/api.js";
import type { PlayerSessionData } from "../../shared/rooms.js";
import type { RoomEvents, RoomStateData } from "../../shared/events.js";

export type BotGameOptions = {
  // The API server, e.g. http://localhost:4000.
  url: string;
  // How many bots, including the host (at least 2).
  bots: number;
  // The host ends the game as soon as it starts, so everyone ties on 0 and a shootout runs
  // (decided 2026-12-12).
  tie?: boolean;
  // FRONTEND_PROXY_SECRET, if known. Each bot then counts as its own player for the per-IP rate
  // limits, as players behind the Next.js server do.
  proxySecret?: string;
  // Runs after the room is created and before anyone joins. Tests use it to shorten the game.
  prepareRoom?: (roomCode: string) => Promise<void>;
  // How long a bot thinks before answering, in milliseconds.
  thinkMs?: [min: number, max: number];
  // Gives up after this long.
  timeoutMs?: number;
  log?: (line: string) => void;
  // Every message each bot receives, for tests that check who was sent what.
  onMessage?: (playerId: string, event: string, payload: unknown) => void;
};

export type BotGameResult = {
  roomCode: string;
  shootout: RoomEvents["shootout:started"] | null;
  finished: RoomEvents["game:finished"];
  answersSent: number;
};

type Bot = { name: string; session: PlayerSessionData; ip: string; socket?: Socket };

const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);

export async function runBotGame(options: BotGameOptions): Promise<BotGameResult> {
  const { url, tie = false, thinkMs = [200, 1_500], timeoutMs = 5 * 60_000 } = options;
  const log = options.log ?? (() => {});
  if (options.bots < 2) throw new Error("At least 2 bots are needed to start a game");

  // REST like the Next.js server: JSON, the player's token, and the proxy headers when possible.
  async function call<T>(path: string, ip: string, body?: object, token?: string): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (options.proxySecret) {
      headers["x-quickdraw-proxy-secret"] = options.proxySecret;
      headers["x-quickdraw-client-ip"] = ip;
    }
    const res = await fetch(`${url}/api${path}`, {
      method: "POST",
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const reply = (await res.json()) as ApiResponse<T>;
    if (!reply.ok) throw new Error(`${path}: ${reply.code} (${reply.message})`);
    return reply.data;
  }

  // Each bot has its own made-up IP from the range kept for testing (198.18.0.0/15).
  const ipOf = (n: number) => `198.18.${Math.floor(Math.random() * 250)}.${n + 1}`;

  const host: Bot = { name: "Bot 1", ip: ipOf(0), session: undefined as never };
  host.session = await call<PlayerSessionData>("/rooms", host.ip, { displayName: host.name });
  const { roomCode } = host.session;
  log(`created room ${roomCode}`);
  await options.prepareRoom?.(roomCode);

  const bots: Bot[] = [host];
  for (let n = 1; n < options.bots; n++) {
    const bot: Bot = { name: `Bot ${n + 1}`, ip: ipOf(n), session: undefined as never };
    bot.session = await call<PlayerSessionData>(`/rooms/${roomCode}/join`, bot.ip, {
      displayName: bot.name,
    });
    bots.push(bot);
  }
  log(`${bots.length} bots in the lobby`);

  let answersSent = 0;
  let shootout: BotGameResult["shootout"] = null;
  const timers = new Set<NodeJS.Timeout>();

  const finished = new Promise<RoomEvents["game:finished"]>((resolve, reject) => {
    const giveUp = setTimeout(() => reject(new Error("The bot game timed out")), timeoutMs);
    timers.add(giveUp);

    // Connects one bot with a fresh ticket and joins the room. Resolves once it has the room state.
    async function connect(bot: Bot): Promise<void> {
      const { ticket } = await call<SocketTicketData>(
        `/rooms/${roomCode}/socket-ticket`,
        bot.ip,
        undefined,
        bot.session.token,
      );
      const socket = io(url, { auth: { ticket }, transports: ["websocket"], reconnection: false });
      bot.socket = socket;
      socket.on("connect_error", reject);
      socket.onAny((event: string, payload: unknown) =>
        options.onMessage?.(bot.session.playerId, event, payload),
      );

      // A random answer, after thinking, when this bot may answer.
      socket.on("question:new", (question: RoomEvents["question:new"]) => {
        if (!question.eligiblePlayerIds.includes(bot.session.playerId)) return;
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            const option = question.options[Math.floor(Math.random() * question.options.length)]!;
            answersSent++;
            socket.emit(
              "answer:submit",
              { questionId: question.questionId, optionId: option.id },
              () => {},
            );
          },
          randomBetween(...thinkMs),
        );
        timers.add(timer);
      });

      await new Promise<void>((done) => socket.once("connect", () => done()));
      const joined = (await socket.emitWithAck("room:join")) as ApiResponse<RoomStateData>;
      if (!joined.ok) throw new Error(`room:join: ${joined.code}`);
    }

    void (async () => {
      for (const bot of bots) await connect(bot);
      const hostSocket = host.socket!;

      hostSocket.on("shootout:started", (payload: RoomEvents["shootout:started"]) => {
        shootout = payload;
        log(`shootout between ${payload.contenderIds.length} players`);
      });
      hostSocket.on("game:finished", (payload: RoomEvents["game:finished"]) => resolve(payload));
      if (tie) {
        // Everyone is on 0 when the host ends it, so the shootout starts at once.
        hostSocket.once("game:started", () => hostSocket.emit("game:end", () => {}));
      }

      const started = (await hostSocket.emitWithAck("game:start")) as ApiResponse<null>;
      if (!started.ok) throw new Error(`game:start: ${started.code} (${started.message})`);
      log("game started");
    })().catch(reject);
  });

  try {
    // Wait first: object properties are read left to right, so `shootout` must be read after the end.
    const result = await finished;
    return { roomCode, shootout, finished: result, answersSent };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    for (const bot of bots) bot.socket?.disconnect();
  }
}
