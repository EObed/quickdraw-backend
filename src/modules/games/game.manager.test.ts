import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { ABANDON_MS, ANSWER_GRACE_MS, HOST_TRANSFER_MS, SHOOTOUT_INTRO_MS } from "./game.engine.js";
import { GameManager } from "./game.manager.js";
import { AppError } from "../../utils/app-error.js";
import {
  makeLobby,
  makeQuestions,
  memoryStore,
  seededRandom,
  START,
} from "./engine-test-helpers.js";
import type { BroadcastEffect, SendEffect } from "./game.types.js";

const ROOM = "room-1";
const QUESTION_MS = 20_000;
const REVEAL_MS = 4_000;

describe("GameManager", () => {
  let delivered: (BroadcastEffect | SendEffect)[];
  let store: ReturnType<typeof memoryStore>;
  let manager: GameManager;

  beforeEach(() => {
    // Fake timers also fake Date.now, so the manager's clock moves only when the test says so.
    vi.useFakeTimers({ now: START });
    delivered = [];
    store = memoryStore();
    let id = 0;
    manager = new GameManager({
      store,
      deliver: (_roomId, message) => delivered.push(message),
      allowSoloStart: false,
      random: seededRandom(),
      newId: () => `gq-${++id}`,
    });
    manager.addRoom(makeLobby(3, { questionCount: 3 }));
  });

  afterEach(() => {
    manager.stop();
    vi.useRealTimers();
  });

  const events = () => delivered.map((message) => message.event);
  const start = () =>
    manager.dispatch(ROOM, { type: "startGame", playerId: "p1", questions: makeQuestions(5) });
  const live = () => {
    const state = manager.getRoom(ROOM)!;
    return state.questions[state.currentQuestionIndex]!;
  };
  const answerCorrectly = (playerId: string) =>
    manager.dispatch(ROOM, {
      type: "submitAnswer",
      playerId,
      questionId: live().id,
      optionId: live().snapshot.correctOptionId,
    });

  it("replies roomNotFound for a room it doesn't have", async () => {
    await expect(manager.dispatch("nope", { type: "leave", playerId: "p1" })).resolves.toEqual({
      ok: false,
      code: "roomNotFound",
    });
  });

  it("keeps the new state and delivers the messages when the engine accepts an action", async () => {
    const result = await start();

    expect(result.ok).toBe(true);
    expect(manager.getRoom(ROOM)?.status).toBe("inProgress");
    expect(events()).toEqual(["game:started", "question:new"]);
    // The question's deadline timer is waiting.
    expect(manager.timerCount).toBe(1);
  });

  it("changes nothing and delivers nothing when the engine rejects an action", async () => {
    const before = manager.getRoom(ROOM);
    const result = await manager.dispatch(ROOM, {
      type: "startGame",
      playerId: "p2",
      questions: makeQuestions(5),
    });

    expect(result).toEqual({ ok: false, code: "notHost" });
    expect(manager.getRoom(ROOM)).toBe(before);
    expect(delivered).toEqual([]);
    expect(manager.timerCount).toBe(0);
  });

  it("closes a question when its deadline timer fires, then shows the next after the reveal", async () => {
    await start();

    await vi.advanceTimersByTimeAsync(QUESTION_MS + ANSWER_GRACE_MS - 1);
    expect(events()).toEqual(["game:started", "question:new"]);

    await vi.advanceTimersByTimeAsync(1);
    expect(events().at(-1)).toBe("question:closed");
    expect(manager.getRoom(ROOM)?.stage).toBe("reveal");

    await vi.advanceTimersByTimeAsync(REVEAL_MS);
    expect(events().at(-1)).toBe("question:new");
    expect(manager.getRoom(ROOM)?.currentQuestionIndex).toBe(1);
  });

  it("replaces the deadline timer when a correct answer closes the question early", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(5_000);
    await answerCorrectly("p2");
    expect(manager.timerCount).toBe(1);

    // Past the old deadline: still exactly one close for question 1, and question 2 is live.
    await vi.advanceTimersByTimeAsync(QUESTION_MS);
    expect(events().filter((event) => event === "question:closed")).toHaveLength(1);
    expect(manager.getRoom(ROOM)?.currentQuestionIndex).toBe(1);
  });

  it("gives one winner when two correct answers arrive together", async () => {
    await start();
    const [first, second] = await Promise.all([answerCorrectly("p2"), answerCorrectly("p3")]);

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, code: "questionClosed" });
    expect(manager.getRoom(ROOM)?.players.map((p) => p.score)).toEqual([0, 1, 0]);
  });

  it("plays a whole game on its own timers and leaves no timers behind", async () => {
    await start();
    await answerCorrectly("p2");
    // Questions 2 and 3 time out: well over (20.3 s + 4 s) × 3 later, the game is over.
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(manager.getRoom(ROOM)).toMatchObject({ status: "finished", endReason: "completed" });
    expect(events().at(-1)).toBe("game:finished");
    expect(manager.timerCount).toBe(0);
  });

  it("cancels a timer when the engine says so: a host back in time keeps the role", async () => {
    await manager.dispatch(ROOM, { type: "playerDisconnected", playerId: "p1" });
    await vi.advanceTimersByTimeAsync(HOST_TRANSFER_MS / 2);
    await manager.dispatch(ROOM, { type: "playerReconnected", playerId: "p1" });

    await vi.advanceTimersByTimeAsync(HOST_TRANSFER_MS);
    expect(manager.getRoom(ROOM)?.hostPlayerId).toBe("p1");
    expect(events()).not.toContain("room:hostChanged");
  });

  it("hands on the host role when the host-transfer timer fires", async () => {
    await manager.dispatch(ROOM, { type: "playerDisconnected", playerId: "p1" });
    await vi.advanceTimersByTimeAsync(HOST_TRANSFER_MS);

    expect(manager.getRoom(ROOM)?.hostPlayerId).toBe("p2");
    expect(events().at(-1)).toBe("room:hostChanged");
  });

  it("adds a player who joins the lobby and tells everyone", async () => {
    await manager.dispatch(ROOM, {
      type: "playerJoined",
      player: { id: "p4", displayName: "Player 4", joinOrder: 4 },
    });

    expect(manager.getRoom(ROOM)?.players.map((p) => p.id)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(delivered).toEqual([
      {
        type: "broadcast",
        event: "room:playerJoined",
        payload: { playerId: "p4", displayName: "Player 4", stateVersion: 1 },
      },
    ]);
  });

  it("runs a tie into the shootout on its own timers", async () => {
    await start();
    // All 3 questions time out: everyone is level on 0, so the shootout intro starts.
    await vi.advanceTimersByTimeAsync(3 * (QUESTION_MS + ANSWER_GRACE_MS + REVEAL_MS));
    expect(manager.getRoom(ROOM)).toMatchObject({ phase: "shootout", stage: "shootoutIntro" });

    // After the 3-second intro, the first shootout question is live.
    await vi.advanceTimersByTimeAsync(SHOOTOUT_INTRO_MS);
    expect(manager.getRoom(ROOM)?.stage).toBe("question");
    expect(delivered.at(-1)).toMatchObject({
      event: "question:new",
      payload: { phase: "shootout", shootoutQuestion: 1 },
    });
  });

  describe("saving (write-through, G8)", () => {
    it("saves each change before delivering any of its messages", async () => {
      const savesWhenDelivered: number[] = [];
      const watched = new GameManager({
        store,
        deliver: () => savesWhenDelivered.push(store.saves.length),
        allowSoloStart: false,
      });
      watched.addRoom(makeLobby(3, { questionCount: 3 }));
      await watched.dispatch(ROOM, {
        type: "startGame",
        playerId: "p1",
        questions: makeQuestions(5),
      });

      expect(store.saves).toHaveLength(1);
      expect(store.saves[0]!.before.status).toBe("waiting");
      expect(store.saves[0]!.after.status).toBe("inProgress");
      // Both messages (game:started, question:new) went out after the save.
      expect(savesWhenDelivered).toEqual([1, 1]);
      watched.stop();
    });

    it("doesn't save when the engine changes nothing or says no", async () => {
      await manager.dispatch(ROOM, { type: "leave", playerId: "nobody" });
      await manager.dispatch(ROOM, {
        type: "startGame",
        playerId: "p2",
        questions: makeQuestions(5),
      });
      expect(store.saves).toEqual([]);
    });

    it("loads a room it doesn't have from the store", async () => {
      const fresh = new GameManager({
        store: memoryStore([makeLobby(3, { questionCount: 3 })]),
        deliver: () => undefined,
        allowSoloStart: false,
      });
      expect(fresh.getRoom(ROOM)).toBeUndefined();

      const result = await fresh.dispatch(ROOM, { type: "leave", playerId: "p3" });
      expect(result.ok).toBe(true);
      expect(fresh.getRoom(ROOM)?.players).toHaveLength(2);
    });

    it("passes on the store's refusal, changes nothing and reloads the room next time", async () => {
      const lobby = makeLobby(3, { questionCount: 3 });
      const refusing = memoryStore([lobby]);
      refusing.save = async () => {
        throw new AppError("questionClosed");
      };
      const sent: unknown[] = [];
      const guarded = new GameManager({
        store: refusing,
        deliver: (_roomId, message) => sent.push(message),
        allowSoloStart: false,
      });

      const result = await guarded.dispatch(ROOM, { type: "leave", playerId: "p3" });
      expect(result).toEqual({ ok: false, code: "questionClosed" });
      expect(sent).toEqual([]);
      // The copy in memory was dropped; the next action loads the stored room again.
      expect(guarded.getRoom(ROOM)).toBeUndefined();
    });

    it("logs any other save failure and replies internalError", async () => {
      const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      store.save = async () => {
        throw new Error("database down");
      };

      const result = await manager.dispatch(ROOM, { type: "leave", playerId: "p3" });
      expect(result).toEqual({ ok: false, code: "internalError" });
      expect(delivered).toEqual([]);
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: ROOM, action: "leave" }),
        "saving a game change failed",
      );
      logged.mockRestore();
    });
  });

  it("stop() cancels every timer", async () => {
    await start();
    manager.stop();
    expect(manager.timerCount).toBe(0);

    await vi.advanceTimersByTimeAsync(QUESTION_MS + ANSWER_GRACE_MS);
    expect(events()).not.toContain("question:closed");
  });

  it("passes on leaving and the host ending the game", async () => {
    await manager.dispatch(ROOM, { type: "leave", playerId: "p3" });
    expect(manager.getRoom(ROOM)?.players.map((p) => p.id)).toEqual(["p1", "p2"]);

    await start();
    await answerCorrectly("p2");
    const ended = await manager.dispatch(ROOM, { type: "endGame", playerId: "p1" });

    expect(ended.ok).toBe(true);
    expect(manager.getRoom(ROOM)).toMatchObject({ status: "finished", endReason: "hostEnded" });
    expect(events()).toEqual([
      "room:playerLeft",
      "game:started",
      "question:new",
      "answer:feedback",
      "score:update",
      "question:closed",
      "game:finished",
    ]);
    // The reveal timer from the answer was cancelled with the rest.
    expect(manager.timerCount).toBe(0);
  });

  it("closes a lobby when the abandon timer fires (G3)", async () => {
    for (const playerId of ["p1", "p2", "p3"]) {
      await manager.dispatch(ROOM, { type: "playerDisconnected", playerId });
    }
    await vi.advanceTimersByTimeAsync(ABANDON_MS - 1);
    expect(manager.getRoom(ROOM)?.status).toBe("waiting");

    await vi.advanceTimersByTimeAsync(1);
    expect(manager.getRoom(ROOM)?.status).toBe("closed");
    expect(manager.timerCount).toBe(0);
  });

  it("logs a timer action that fails instead of crashing, and the room keeps working", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    // A delivery that breaks when the question closes.
    const broken = new GameManager({
      store: memoryStore(),
      deliver: (_roomId, message) => {
        if (message.event === "question:closed") throw new Error("socket down");
      },
      allowSoloStart: false,
    });
    broken.addRoom(makeLobby(3, { questionCount: 3 }));
    await broken.dispatch(ROOM, {
      type: "startGame",
      playerId: "p1",
      questions: makeQuestions(5),
    });

    await vi.advanceTimersByTimeAsync(QUESTION_MS + ANSWER_GRACE_MS);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, timer: "questionDeadline" }),
      "timer action failed",
    );

    // The failure didn't jam the room's queue: the next action still runs.
    await expect(broken.dispatch(ROOM, { type: "leave", playerId: "p3" })).resolves.toMatchObject({
      ok: true,
    });
    broken.stop();
    logged.mockRestore();
  });
});

describe("GameManager.recover (restart recovery, G10)", () => {
  // The rooms a server left behind, saved before it stopped: a game started at START with its first
  // question live, and a lobby.
  async function leftBehind() {
    const store = memoryStore([makeLobby(3, { questionCount: 3 })]);
    const before = new GameManager({ store, deliver: () => {}, allowSoloStart: false });
    await before.dispatch(ROOM, { type: "startGame", playerId: "p1", questions: makeQuestions(5) });
    before.stop();
    const lobby = makeLobby(2);
    store.saved.set("lobby-1", { ...lobby, id: "lobby-1" });
    return store;
  }

  const restartedManager = (store: ReturnType<typeof memoryStore>) =>
    new GameManager({ store, deliver: () => {}, allowSoloStart: false });

  beforeEach(() => vi.useFakeTimers({ now: START }));
  afterEach(() => vi.useRealTimers());

  it("resumes running games with their timers, and leaves lobbies alone", async () => {
    const store = await leftBehind();
    vi.setSystemTime(START + 5_000);
    const manager = restartedManager(store);

    await expect(manager.recover()).resolves.toEqual({ resumed: 1, finished: 0 });
    expect(manager.getRoom(ROOM)?.players.every((p) => p.connection === "disconnected")).toBe(true);
    expect(manager.getRoom("lobby-1")).toBeUndefined();
    // The question deadline, the host transfer and the abandon timers.
    expect(manager.timerCount).toBe(3);
    // Saved before anything else happens (write-through).
    expect(store.saved.get(ROOM)).toBe(manager.getRoom(ROOM));
    manager.stop();
  });

  it("closes a question whose time ran out while the server was down, then carries on", async () => {
    const store = await leftBehind();
    vi.setSystemTime(START + QUESTION_MS + 60_000);
    const manager = restartedManager(store);

    await manager.recover();
    // The overdue deadline timer fires straight away.
    await vi.advanceTimersByTimeAsync(0);
    const room = manager.getRoom(ROOM)!;
    expect(room.stage).toBe("reveal");
    expect(room.questions[0]).toMatchObject({ status: "unanswered", endReason: "timeout" });

    await vi.advanceTimersByTimeAsync(REVEAL_MS);
    expect(manager.getRoom(ROOM)).toMatchObject({ stage: "question", currentQuestionIndex: 1 });
    manager.stop();
  });

  it("finishes a game idle for more than 10 minutes", async () => {
    const store = await leftBehind();
    vi.setSystemTime(START + 10 * 60_000 + 1);
    const manager = restartedManager(store);

    await expect(manager.recover()).resolves.toEqual({ resumed: 0, finished: 1 });
    expect(manager.getRoom(ROOM)).toMatchObject({ status: "finished", endReason: "serverRestart" });
    expect(manager.timerCount).toBe(0);
  });

  it("logs a room it can't recover and carries on with the rest", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const store = await leftBehind();
    store.inProgressRoomIds = async () => ["missing", ROOM];
    const manager = restartedManager(store);

    await expect(manager.recover()).resolves.toEqual({ resumed: 1, finished: 0 });
    expect(logged).toHaveBeenCalledWith(
      { roomId: "missing", code: "roomNotFound" },
      "recovering a game failed",
    );
    manager.stop();
    logged.mockRestore();
  });
});
