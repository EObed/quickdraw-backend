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
  playerDisconnected,
  playerJoined,
  playerReconnected,
  questionDeadlinePassed,
  revealOver,
  serverRestarted,
  shootoutIntroOver,
  startGame,
  submitAnswer,
} from "./game.engine.js";
import type {
  BroadcastEffect,
  EngineAction,
  EngineContext,
  EngineResult,
  RoomState,
  SendEffect,
  Timer,
  TimerSlot,
} from "./game.types.js";
import type { GameStore } from "./game.store.js";
import { RoomQueue } from "./room-queue.js";

export type GameManagerOptions = {
  // Where rooms are loaded from and every change is saved (PrismaGameStore in the app).
  store: GameStore;
  // Sends a message to the room or to one player. Phase 5 passes Socket.IO in here.
  deliver: (roomId: string, message: BroadcastEffect | SendEffect) => void;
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
    return this.queue.run(roomId, async (): Promise<EngineResult> => {
      const state = this.rooms.get(roomId) ?? (await this.store.load(roomId));
      if (!state) return { ok: false, code: "roomNotFound" };
      this.rooms.set(roomId, state);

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
      // A finished or closed room needs no more timers.
      if (result.state.status === "finished" || result.state.status === "closed") {
        this.clearAllTimers(roomId);
      }
      return result;
    });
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

  // Cancels every timer, e.g. when the server shuts down or at the end of a test.
  stop(): void {
    for (const roomId of this.timers.keys()) this.clearAllTimers(roomId);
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
