import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import {
  ABANDON_MS,
  ANSWER_GRACE_MS,
  HOST_TRANSFER_MS,
  LOBBY_IDLE_MS,
  SHOOTOUT_INTRO_MS,
} from "./game.engine.js";
import { CLEANUP_INTERVAL_MS, ENDED_ROOM_KEEP_MS, GameManager } from "./game.manager.js";
import { AppError } from "../../utils/app-error.js";
import {
  makeLobby,
  makeQuestions,
  memoryStore,
  seededRandom,
  START,
} from "./engine-test-helpers.js";
import type { GameManagerOptions } from "./game.manager.js";
import type { RoomState } from "./game.types.js";

type Delivered = Parameters<GameManagerOptions["deliver"]>[1];

const ROOM = "room-1";
const QUESTION_MS = 20_000;
const REVEAL_MS = 4_000;

describe("GameManager", () => {
  let delivered: Delivered[];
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

  const events = () =>
    delivered.map((message) => ("event" in message ? message.event : message.type));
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

  it("keeps the host-transfer timer after the game finishes, so someone can start a rematch", async () => {
    await start();
    await answerCorrectly("p2");
    // The host drops during the game, which then ends.
    await manager.dispatch(ROOM, { type: "playerDisconnected", playerId: "p1" });
    await manager.dispatch(ROOM, { type: "endGame", playerId: "p1" });
    expect(manager.getRoom(ROOM)?.status).toBe("finished");
    expect(manager.timerCount).toBe(1);

    await vi.advanceTimersByTimeAsync(HOST_TRANSFER_MS);
    expect(manager.getRoom(ROOM)?.hostPlayerId).toBe("p2");
    expect(manager.timerCount).toBe(0);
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
        if (message.type !== "pushRoomState" && message.event === "question:closed")
          throw new Error("socket down");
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
    // Caught inside the room's queue, like any action that fails unexpectedly.
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, action: "timerFired" }),
      "game action failed",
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

describe("GameManager.cleanup (cleanup sweep, G11)", () => {
  const DAY = 24 * 60 * 60_000;
  const NOW = START + 30 * DAY;
  const room = (id: string, changes: Partial<RoomState>): RoomState => ({
    ...makeLobby(2),
    id,
    ...changes,
  });

  // Rooms of every kind and age, all saved in the store.
  function rooms() {
    return memoryStore([
      room("idle-lobby", { lastActivityAt: NOW - LOBBY_IDLE_MS }),
      room("busy-lobby", { lastActivityAt: NOW - LOBBY_IDLE_MS + 1 }),
      room("old-finished", { status: "finished", endedAt: NOW - ENDED_ROOM_KEEP_MS - 1 }),
      room("new-finished", { status: "finished", endedAt: NOW - ENDED_ROOM_KEEP_MS }),
      room("old-closed", { status: "closed", endedAt: NOW - ENDED_ROOM_KEEP_MS - 1 }),
      room("old-game", { status: "inProgress", lastActivityAt: NOW - 20 * DAY }),
    ]);
  }

  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it("closes idle lobbies and deletes rooms that ended more than 7 days ago", async () => {
    const store = rooms();
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });

    const counts = await manager.cleanup();

    expect(counts).toMatchObject({ lobbiesClosed: 1, roomsDeleted: 2 });
    expect(store.saved.get("idle-lobby")).toMatchObject({ status: "closed", endedAt: NOW });
    expect(store.saved.get("busy-lobby")?.status).toBe("waiting");
    expect([...store.saved.keys()].sort()).toEqual([
      "busy-lobby",
      "idle-lobby",
      "new-finished",
      "old-game",
    ]);
  });

  it("drops finished and closed rooms from memory, but not running ones", async () => {
    const store = rooms();
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });
    for (const id of ["new-finished", "old-game", "busy-lobby"]) {
      manager.addRoom(store.saved.get(id)!);
    }

    const counts = await manager.cleanup();

    // The new-finished room, and the idle lobby the sweep has just closed.
    expect(counts.roomsForgotten).toBe(2);
    expect(manager.getRoom("new-finished")).toBeUndefined();
    expect(manager.getRoom("idle-lobby")).toBeUndefined();
    expect(manager.getRoom("old-game")).toBeDefined();
    expect(manager.getRoom("busy-lobby")).toBeDefined();
    // Still in the database, so it can be loaded again.
    await manager.dispatch("new-finished", { type: "leave", playerId: "p2" });
    expect(manager.getRoom("new-finished")?.status).toBe("finished");
  });

  it("runs once at the start and then every 15 minutes, until stopped", async () => {
    const store = rooms();
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });
    const sweep = vi.spyOn(manager, "cleanup");

    manager.startCleanup();
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);

    manager.stop();
    await vi.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS * 4);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("does nothing if a sweep is already running", async () => {
    const store = rooms();
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });

    const [first, second] = await Promise.all([manager.cleanup(), manager.cleanup()]);

    expect(first.lobbiesClosed).toBe(1);
    expect(second).toEqual({ lobbiesClosed: 0, roomsDeleted: 0, roomsForgotten: 0 });
  });

  it("logs a sweep that fails and tries again next time", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const store = rooms();
    store.idleLobbyIds = async () => {
      throw new Error("database down");
    };
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });

    manager.startCleanup();
    await vi.advanceTimersByTimeAsync(0);
    expect(logged).toHaveBeenCalledWith({ err: expect.any(Error) }, "cleanup sweep failed");
    // The failed sweep released its lock.
    await expect(manager.cleanup()).rejects.toThrow("database down");
    manager.stop();
    logged.mockRestore();
  });
});

describe("GameManager.join (G2, G8)", () => {
  const newPlayer = { id: "p9", displayName: "Player 9", joinOrder: 9 };
  let delivered: Delivered[];
  let store: ReturnType<typeof memoryStore>;
  let manager: GameManager;

  beforeEach(() => {
    delivered = [];
    store = memoryStore([makeLobby(2, { questionCount: 3 })]);
    manager = new GameManager({
      store,
      deliver: (_roomId, message) => delivered.push(message),
      allowSoloStart: false,
    });
  });
  afterEach(() => manager.stop());

  it("saves the player, adds them to the live lobby and tells everyone", async () => {
    const save = vi.fn(async () => newPlayer);

    const result = await manager.join(ROOM, save);

    expect(result.ok).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(manager.getRoom(ROOM)?.players.map((p) => p.id)).toEqual(["p1", "p2", "p9"]);
    expect(delivered.map((m) => ("event" in m ? m.event : m.type))).toEqual(["room:playerJoined"]);
    // Saved like any other change (write-through).
    expect(store.saved.get(ROOM)).toBe(manager.getRoom(ROOM));
  });

  it("refuses a game that has started without saving anything", async () => {
    await manager.dispatch(ROOM, {
      type: "startGame",
      playerId: "p1",
      questions: makeQuestions(5),
    });
    const save = vi.fn(async () => newPlayer);

    await expect(manager.join(ROOM, save)).resolves.toEqual({
      ok: false,
      code: "gameAlreadyStarted",
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("can't be overtaken by a start: a join queued after it is refused", async () => {
    const save = vi.fn(async () => newPlayer);
    const [started, joined] = await Promise.all([
      manager.dispatch(ROOM, { type: "startGame", playerId: "p1", questions: makeQuestions(5) }),
      manager.join(ROOM, save),
    ]);

    expect(started.ok).toBe(true);
    expect(joined).toEqual({ ok: false, code: "gameAlreadyStarted" });
    expect(save).not.toHaveBeenCalled();
  });

  it("passes on the database's refusal and changes nothing", async () => {
    const before = await store.load(ROOM);
    const save = vi.fn(async () => {
      throw new AppError("nameTaken");
    });

    await expect(manager.join(ROOM, save)).rejects.toMatchObject({ code: "nameTaken" });
    expect(manager.getRoom(ROOM)).toBe(before);
    expect(delivered).toEqual([]);
  });

  it("replies roomNotFound for a room that doesn't exist", async () => {
    const save = vi.fn(async () => newPlayer);
    await expect(manager.join("nope", save)).resolves.toEqual({
      ok: false,
      code: "roomNotFound",
    });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("GameManager.start (questions picked in the queue)", () => {
  let store: ReturnType<typeof memoryStore>;
  let manager: GameManager;

  beforeEach(() => {
    store = memoryStore([makeLobby(3, { questionCount: 3 })]);
    manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });
  });
  afterEach(() => manager.stop());

  it("asks for questionCount + 5 questions for the room's category, then starts", async () => {
    const pick = vi.fn(async () => makeQuestions(8));

    const result = await manager.start(ROOM, "p1", pick);

    expect(result.ok).toBe(true);
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ categoryId: null }), 3 + 5);
    expect(manager.getRoom(ROOM)?.status).toBe("inProgress");
  });

  it("never reads the question bank for a start the engine would refuse", async () => {
    const pick = vi.fn(async () => makeQuestions(8));

    await expect(manager.start(ROOM, "p2", pick)).resolves.toEqual({
      ok: false,
      code: "notHost",
    });
    await manager.start(ROOM, "p1", pick);
    await expect(manager.start(ROOM, "p1", pick)).resolves.toEqual({
      ok: false,
      code: "gameAlreadyStarted",
    });
    await expect(manager.start("nope", "p1", pick)).resolves.toEqual({
      ok: false,
      code: "roomNotFound",
    });
    // Only the one start that went ahead read the bank.
    expect(pick).toHaveBeenCalledOnce();
  });

  it("refuses when the bank has too few questions, saying how many there are", async () => {
    const result = await manager.start(ROOM, "p1", async () => makeQuestions(4));

    expect(result).toMatchObject({ ok: false, code: "notEnoughQuestions" });
    expect(!result.ok && result.message).toContain("4 available");
    expect(manager.getRoom(ROOM)?.status).toBe("waiting");
  });
});

describe("GameManager.rematch (settings checked in the queue)", () => {
  let store: ReturnType<typeof memoryStore>;
  let manager: GameManager;
  let delivered: Delivered[];

  // A finished game in the store.
  beforeEach(() => {
    delivered = [];
    const finished: RoomState = {
      ...makeLobby(3, { questionCount: 3 }),
      status: "finished",
      stage: "results",
      endReason: "completed",
      decidedBy: "score",
      endedAt: START,
    };
    store = memoryStore([finished]);
    manager = new GameManager({
      store,
      deliver: (_roomId, message) => delivered.push(message),
      allowSoloStart: false,
    });
  });
  afterEach(() => manager.stop());

  it("checks the merged settings, saves the lobby and pushes everyone the room state", async () => {
    const check = vi.fn(async () => {});

    const result = await manager.rematch(ROOM, "p1", { questionDurationSec: 30 }, check);

    expect(result.ok).toBe(true);
    expect(check).toHaveBeenCalledWith({
      categoryId: null,
      questionCount: 3,
      questionDurationSec: 30,
      revealDurationSec: 4,
      maxPlayers: 12,
    });
    expect(store.saved.get(ROOM)).toMatchObject({ status: "waiting", gameNumber: 2 });
    expect(delivered).toEqual([{ type: "pushRoomState" }]);
  });

  it("never checks the bank for a rematch the engine would refuse", async () => {
    const check = vi.fn(async () => {});

    await expect(manager.rematch(ROOM, "p2", {}, check)).resolves.toEqual({
      ok: false,
      code: "notHost",
    });
    await manager.rematch(ROOM, "p1", {}, check);
    await expect(manager.rematch(ROOM, "p1", {}, check)).resolves.toEqual({
      ok: false,
      code: "gameNotFinished",
    });
    expect(check).toHaveBeenCalledOnce();
  });

  it("passes on the check's refusal and leaves the results in place", async () => {
    const result = await manager.rematch(ROOM, "p1", { questionCount: 30 }, async () => {
      throw new AppError("notEnoughQuestions", "Not enough questions (20 available)");
    });

    expect(result).toEqual({
      ok: false,
      code: "notEnoughQuestions",
      message: "Not enough questions (20 available)",
    });
    expect(manager.getRoom(ROOM)?.status).toBe("finished");
  });
});

describe("GameManager when something fails unexpectedly", () => {
  afterEach(() => vi.restoreAllMocks());

  it("replies internalError if the database can't load the room, and works again once it can", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const store = memoryStore([makeLobby(3, { questionCount: 3 })]);
    const realLoad = store.load;
    store.load = async () => {
      throw new Error("database unreachable");
    };
    const manager = new GameManager({ store, deliver: () => {}, allowSoloStart: false });

    await expect(manager.dispatch(ROOM, { type: "leave", playerId: "p3" })).resolves.toEqual({
      ok: false,
      code: "internalError",
    });
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, action: "leave" }),
      "game action failed",
    );

    store.load = realLoad;
    await expect(manager.dispatch(ROOM, { type: "leave", playerId: "p3" })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("replies internalError if the questions can't be read, and the lobby stays open", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const manager = new GameManager({
      store: memoryStore([makeLobby(3, { questionCount: 3 })]),
      deliver: () => {},
      allowSoloStart: false,
    });

    const result = await manager.start(ROOM, "p1", async () => {
      throw new Error("database unreachable");
    });

    expect(result).toEqual({ ok: false, code: "internalError" });
    expect(manager.getRoom(ROOM)?.status).toBe("waiting");
  });

  it("still passes a join's own refusal (an AppError) to the caller", async () => {
    const manager = new GameManager({
      store: memoryStore([makeLobby(2)]),
      deliver: () => {},
      allowSoloStart: false,
    });
    await expect(
      manager.join(ROOM, async () => {
        throw new AppError("roomFull");
      }),
    ).rejects.toMatchObject({ code: "roomFull" });
  });
});
