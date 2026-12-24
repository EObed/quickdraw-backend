// The GameManager runs the engine for real (guide §4, G8, G9). It keeps each room's live state in
// memory, runs every action for a room through that room's queue so two never overlap, turns the
// engine's timer effects into real timers, and hands messages to `deliver`, which Phase 5 connects to
// Socket.IO. Every change is saved to the store before anyone is told about it (write-through, G8).
// It doesn't decide any rules itself: those all live in game.engine.ts.

import { randomUUID } from "node:crypto";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import {
  abandonDue,
  endGame,
  hostTransferDue,
  leave,
  LOBBY_IDLE_MS,
  lobbyExpired,
  playerDisconnected,
  playerJoined,
  playerReconnected,
  questionDeadlinePassed,
  questionsToPick,
  rematch,
  rematchRefusal,
  revealOver,
  serverRestarted,
  shootoutIntroOver,
  startGame,
  startRefusal,
  submitAnswer,
} from "./game.engine.js";
import type {
  BroadcastEffect,
  EngineAction,
  EngineContext,
  EngineResult,
  GameSettings,
  PushRoomStateEffect,
  RoomState,
  SendEffect,
  SourceQuestion,
  Timer,
  TimerSlot,
} from "./game.types.js";
import type { GameStore } from "./game.store.js";
import { RoomQueue } from "./room-queue.js";

// How long finished and closed rooms stay in the database before the sweep deletes them (G11; closed
// rooms too, decided 2026-12-12).
export const ENDED_ROOM_KEEP_MS = 7 * 24 * 60 * 60_000;
// How often the cleanup sweep runs, in-process: the free tier has no cron (G11).
export const CLEANUP_INTERVAL_MS = 15 * 60_000;

export type GameManagerOptions = {
  // Where rooms are loaded from and every change is saved (PrismaGameStore in the app).
  store: GameStore;
  // Sends a message to the room or to one player, or each player their room state. Phase 5 passes
  // Socket.IO in here.
  deliver: (roomId: string, message: BroadcastEffect | SendEffect | PushRoomStateEffect) => void;
  // Allows solo starts, for testing in development (G2).
  allowSoloStart: boolean;
  // The rest can be swapped in tests; by default the real clock, randomness and ids are used.
  now?: () => number;
  random?: () => number;
  newId?: () => string;
};

export class GameManager {
  private readonly rooms = new Map<string, RoomState>();
  // At most one timer per room and slot (G9).
  private readonly timers = new Map<string, Map<TimerSlot, NodeJS.Timeout>>();
  private readonly queue = new RoomQueue();
  private cleanupTimer: NodeJS.Timeout | undefined;
  private cleaning = false;
  private readonly store: GameStore;
  private readonly deliver: GameManagerOptions["deliver"];
  private readonly allowSoloStart: boolean;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly newId: () => string;

  constructor(options: GameManagerOptions) {
    this.store = options.store;
    this.deliver = options.deliver;
    this.allowSoloStart = options.allowSoloStart;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.newId = options.newId ?? randomUUID;
  }

  // Starts tracking a room, e.g. one just created (createLobbyState) or rebuilt after a restart.
  addRoom(state: RoomState): void {
    this.rooms.set(state.id, state);
  }

  // The current live state of a room, if this manager has it.
  getRoom(roomId: string): RoomState | undefined {
    return this.rooms.get(roomId);
  }

  // Runs one action for a room, after any actions already queued for it. A room this manager doesn't
  // have yet (e.g. just created over REST) is loaded from the store first. If the engine accepts the
  // action, the change is saved, then the new state is kept and its effects are carried out. If the
  // engine or the save says no, nothing changes and the caller gets the error (Phase 5 sends it back
  // as the acknowledgement, G18).
  dispatch(roomId: string, action: EngineAction): Promise<EngineResult> {
    return this.inQueue(roomId, action.type, () => this.run(roomId, action));
  }

  // A new player joins a lobby (G2), in the room's queue so a join and a start can never overlap
  // (decided 2026-12-12). The live state must still be a lobby; then `savePlayer` writes them to the
  // database (with its own lobby checks, throwing an AppError such as roomFull or nameTaken), and
  // the engine adds them and tells everyone.
  join(
    roomId: string,
    savePlayer: () => Promise<{ id: string; displayName: string; joinOrder: number }>,
  ): Promise<EngineResult> {
    return this.inQueue(roomId, "join", async () => {
      const state = await this.load(roomId);
      if (!state) return { ok: false, code: "roomNotFound" };
      if (state.status !== "waiting") return { ok: false, code: "gameAlreadyStarted" };
      const player = await savePlayer();
      return this.run(roomId, { type: "playerJoined", player });
    });
  }

  // The host starts the game (decided 2026-12-12: the questions are picked in the room's queue). The
  // engine's checks run on the live state first, so a refused start never reads the question bank;
  // then `pickQuestions` reads questionsToPick(settings) random questions and the game starts.
  start(
    roomId: string,
    playerId: string,
    pickQuestions: (settings: GameSettings, count: number) => Promise<SourceQuestion[]>,
  ): Promise<EngineResult> {
    return this.inQueue(roomId, "startGame", async () => {
      const state = await this.load(roomId);
      if (!state) return { ok: false, code: "roomNotFound" };
      const refusal = startRefusal(state, playerId, this.context());
      if (refusal) return refusal;
      const questions = await pickQuestions(state.settings, questionsToPick(state.settings));
      return this.run(roomId, { type: "startGame", playerId, questions });
    });
  }

  // The host plays again in the same room once the game has finished. `changes` are the settings to
  // change; the rest stay as they were. The engine's checks run on the live state first; then
  // `checkSettings` makes sure the question bank can support the new settings (throwing an AppError
  // such as notEnoughQuestions, which becomes the result), and the room goes back to its lobby.
  rematch(
    roomId: string,
    playerId: string,
    changes: Partial<GameSettings>,
    checkSettings: (settings: GameSettings) => Promise<void>,
  ): Promise<EngineResult> {
    return this.inQueue(roomId, "rematch", async () => {
      const state = await this.load(roomId);
      if (!state) return { ok: false, code: "roomNotFound" };
      const refusal = rematchRefusal(state, playerId);
      if (refusal) return refusal;
      const settings = { ...state.settings, ...changes };
      try {
        await checkSettings(settings);
      } catch (error) {
        if (error instanceof AppError)
          return { ok: false, code: error.code, message: error.message };
        throw error;
      }
      return this.run(roomId, { type: "rematch", playerId, settings });
    });
  }

  // Runs a task in the room's queue. An unexpected error, such as the database being briefly
  // unreachable, becomes internalError for this one action instead of a thrown error, so no caller
  // (a socket handler, a timer) can bring the server down with it. The AppErrors join's savePlayer
  // throws on purpose (roomFull, nameTaken) still reach the caller.
  private inQueue(
    roomId: string,
    action: string,
    task: () => Promise<EngineResult>,
  ): Promise<EngineResult> {
    return this.queue.run(roomId, async (): Promise<EngineResult> => {
      try {
        return await task();
      } catch (error) {
        if (error instanceof AppError) throw error;
        logger.error({ err: error, roomId, action }, "game action failed");
        return { ok: false, code: "internalError" };
      }
    });
  }

  // The room's live state, loaded from the store the first time.
  private async load(roomId: string): Promise<RoomState | null> {
    const state = this.rooms.get(roomId) ?? (await this.store.load(roomId));
    if (state) this.rooms.set(roomId, state);
    return state;
  }

  // Applies one action, saves the change and carries out the effects. Runs inside the room's queue.
  private async run(roomId: string, action: EngineAction): Promise<EngineResult> {
    const state = await this.load(roomId);
    if (!state) return { ok: false, code: "roomNotFound" };

    const result = this.apply(state, action, this.context());
    if (!result.ok) return result;

    // Engine functions that change nothing return the same state object: nothing to save.
    if (result.state !== state) {
      try {
        await this.store.save(state, result.state);
      } catch (error) {
        // The stored room is ahead of this copy, so drop it and load it fresh next time.
        this.rooms.delete(roomId);
        if (error instanceof AppError) return { ok: false, code: error.code };
        logger.error({ err: error, roomId, action: action.type }, "saving a game change failed");
        return { ok: false, code: "internalError" };
      }
    }

    this.rooms.set(roomId, result.state);
    for (const effect of result.effects) {
      if (effect.type === "setTimer") this.setTimer(roomId, effect.at, effect.timer);
      else if (effect.type === "clearTimer") this.clearTimer(roomId, effect.slot);
      else this.deliver(roomId, effect);
    }
    // A closed room needs no more timers. A finished one only keeps the host-transfer timer, so a
    // host who has gone can hand the role on and someone else can start a rematch.
    if (result.state.status === "closed") {
      this.clearAllTimers(roomId);
    } else if (result.state.status === "finished") {
      this.clearTimer(roomId, "progress");
      this.clearTimer(roomId, "abandon");
    }
    return result;
  }

  // Takes back every game that was running when the server stopped (G10). Run it once at boot,
  // before accepting sockets. Returns how many rooms were resumed and how many were finished.
  async recover(): Promise<{ resumed: number; finished: number }> {
    const counts = { resumed: 0, finished: 0 };
    for (const roomId of await this.store.inProgressRoomIds()) {
      const result = await this.dispatch(roomId, { type: "serverRestarted" });
      if (!result.ok) {
        logger.error({ roomId, code: result.code }, "recovering a game failed");
      } else if (result.state.status === "finished") {
        counts.finished++;
      } else {
        counts.resumed++;
      }
    }
    return counts;
  }

  // The cleanup sweep (G11): closes lobbies idle for 2 hours, deletes rooms that ended more than
  // 7 days ago, and drops finished and closed rooms from memory (decided 2026-12-12; they can still
  // be loaded from the database). A sweep that starts while another is running does nothing.
  async cleanup(): Promise<{
    lobbiesClosed: number;
    roomsDeleted: number;
    roomsForgotten: number;
  }> {
    const counts = { lobbiesClosed: 0, roomsDeleted: 0, roomsForgotten: 0 };
    if (this.cleaning) return counts;
    this.cleaning = true;
    try {
      // Through the engine and the room's queue like any other change, so the copy in memory stays
      // the same as the database (G8).
      for (const roomId of await this.store.idleLobbyIds(this.now() - LOBBY_IDLE_MS)) {
        const result = await this.dispatch(roomId, { type: "lobbyExpired" });
        if (result.ok && result.state.status === "closed") counts.lobbiesClosed++;
      }

      counts.roomsDeleted = await this.store.deleteEndedBefore(this.now() - ENDED_ROOM_KEEP_MS);

      // Each room is dropped in its own queue, after any action already waiting for it.
      for (const roomId of [...this.rooms.keys()]) {
        const forgotten = await this.queue.run(roomId, () => {
          const status = this.rooms.get(roomId)?.status;
          if (status !== "finished" && status !== "closed") return false;
          this.rooms.delete(roomId);
          return true;
        });
        if (forgotten) counts.roomsForgotten++;
      }
      return counts;
    } finally {
      this.cleaning = false;
    }
  }

  // Runs the cleanup sweep now and then every CLEANUP_INTERVAL_MS until stop().
  startCleanup(): void {
    const sweep = () => {
      this.cleanup()
        .then((counts) => logger.info(counts, "cleanup sweep done"))
        .catch((error: unknown) => logger.error({ err: error }, "cleanup sweep failed"));
    };
    sweep();
    this.cleanupTimer = setInterval(sweep, CLEANUP_INTERVAL_MS);
  }

  // Cancels every timer and the cleanup sweep, e.g. when the server shuts down or at the end of a test.
  stop(): void {
    for (const roomId of this.timers.keys()) this.clearAllTimers(roomId);
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  // Resolves once every queued action has finished, e.g. before shutting down or between tests.
  idle(): Promise<void> {
    return this.queue.idle();
  }

  // How many timers are waiting, across all rooms. For tests and monitoring.
  get timerCount(): number {
    let count = 0;
    for (const slots of this.timers.values()) count += slots.size;
    return count;
  }

  private context(): EngineContext {
    return {
      now: this.now(),
      random: this.random,
      newId: this.newId,
      allowSoloStart: this.allowSoloStart,
    };
  }

  // Picks the engine function for an action.
  private apply(state: RoomState, action: EngineAction, ctx: EngineContext): EngineResult {
    switch (action.type) {
      case "playerJoined":
        return playerJoined(state, action, ctx);
      case "startGame":
        return startGame(state, action, ctx);
      case "submitAnswer":
        return submitAnswer(state, action, ctx);
      case "endGame":
        return endGame(state, action, ctx);
      case "rematch":
        return rematch(state, action, ctx);
      case "leave":
        return leave(state, action, ctx);
      case "playerDisconnected":
        return playerDisconnected(state, action, ctx);
      case "playerReconnected":
        return playerReconnected(state, action, ctx);
      case "timerFired":
        return this.applyTimer(state, action.timer, ctx);
      case "serverRestarted":
        return serverRestarted(state, ctx);
      case "lobbyExpired":
        return lobbyExpired(state, ctx);
    }
  }

  private applyTimer(state: RoomState, timer: Timer, ctx: EngineContext): EngineResult {
    switch (timer.kind) {
      case "questionDeadline":
        return questionDeadlinePassed(state, { questionId: timer.questionId }, ctx);
      case "revealOver":
        return revealOver(state, ctx);
      case "hostTransfer":
        return hostTransferDue(state, { hostPlayerId: timer.hostPlayerId }, ctx);
      case "abandon":
        return abandonDue(state, ctx);
      case "shootoutIntroOver":
        return shootoutIntroOver(state, ctx);
    }
  }

  // Sets the timer for one slot, replacing any timer already in it. When it fires, it goes through
  // the room's queue like any other action, so it can't overlap an answer (G9).
  private setTimer(roomId: string, at: number, timer: Timer): void {
    this.clearTimer(roomId, timer.slot);
    const handle = setTimeout(
      () => {
        this.timers.get(roomId)?.delete(timer.slot);
        this.dispatch(roomId, { type: "timerFired", timer }).catch((error: unknown) => {
          logger.error({ err: error, roomId, timer: timer.kind }, "timer action failed");
        });
      },
      Math.max(0, at - this.now()),
    );

    let slots = this.timers.get(roomId);
    if (!slots) this.timers.set(roomId, (slots = new Map()));
    slots.set(timer.slot, handle);
  }

  private clearTimer(roomId: string, slot: TimerSlot): void {
    const slots = this.timers.get(roomId);
    const handle = slots?.get(slot);
    if (handle === undefined) return;
    clearTimeout(handle);
    slots!.delete(slot);
  }

  private clearAllTimers(roomId: string): void {
    for (const handle of this.timers.get(roomId)?.values() ?? []) clearTimeout(handle);
    this.timers.delete(roomId);
  }
}
