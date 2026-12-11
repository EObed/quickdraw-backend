import { describe, expect, it } from "vitest";
import { ANSWER_GRACE_MS, buildSnapshot, startGame, submitAnswer } from "./game.engine.js";
import {
  makeContext,
  makeLobby,
  makeQuestions,
  seededRandom,
  START,
} from "./engine-test-helpers.js";
import type { EngineResult, OptionId, RoomState } from "./game.types.js";

// Unwraps a successful result, failing the test with the error code otherwise.
function expectOk(result: EngineResult) {
  if (!result.ok) throw new Error(`Expected ok, got ${result.code}`);
  return result;
}

describe("buildSnapshot", () => {
  it("shuffles the options, names them a–d in order and remembers the correct id", () => {
    const [question] = makeQuestions(1);
    const snapshot = buildSnapshot(question!, seededRandom());

    expect(snapshot.options.map((option) => option.id)).toEqual(["a", "b", "c", "d"]);
    const correct = snapshot.options.find((option) => option.id === snapshot.correctOptionId);
    expect(correct?.text).toBe("Right 1");
    expect(snapshot.options.map((option) => option.text).sort()).toEqual(
      question!.options.map((option) => option.text).sort(),
    );
  });

  it("puts the correct answer in every position across many shuffles", () => {
    const [question] = makeQuestions(1);
    const random = seededRandom(7);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(buildSnapshot(question!, random).correctOptionId);

    // If the bank always lists the answer first, the shuffle must still hide it (G7).
    expect([...seen].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("refuses a question without exactly 4 options and 1 correct", () => {
    const [question] = makeQuestions(1);
    const threeOptions = { ...question!, options: question!.options.slice(0, 3) };
    const twoCorrect = {
      ...question!,
      options: question!.options.map((option, i) => ({ ...option, isCorrect: i < 2 })),
    };

    expect(() => buildSnapshot(threeOptions, seededRandom())).toThrow();
    expect(() => buildSnapshot(twoCorrect, seededRandom())).toThrow();
  });
});

describe("startGame", () => {
  const start = (state: RoomState, playerId = "p1", questions = makeQuestions(15)) =>
    startGame(state, { playerId, questions }, makeContext());

  it("starts the game and makes the first question live", () => {
    const { state } = expectOk(start(makeLobby()));

    expect(state).toMatchObject({
      status: "inProgress",
      stage: "question",
      phase: "main",
      currentQuestionIndex: 0,
      startedAt: START,
    });
    expect(state.questions[0]).toMatchObject({
      status: "active",
      startedAt: START,
      endsAt: START + 20_000,
    });
    expect(state.questions.slice(1).every((question) => question.status === "pending")).toBe(true);
  });

  it("keeps the main questions, then up to 5 reserved for a shootout", () => {
    const { state } = expectOk(start(makeLobby()));

    expect(state.questions).toHaveLength(15);
    expect(state.questions.map((q) => q.position)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
    const main = state.questions.filter((q) => q.phase === "main");
    const reserve = state.questions.filter((q) => q.phase === "shootout");
    expect(main).toHaveLength(10);
    expect(reserve.map((q) => q.shootoutQuestion)).toEqual([1, 2, 3, 4, 5]);
    expect(main.every((q) => q.shootoutQuestion === null)).toBe(true);
  });

  it("keeps at most 5 reserve questions, however many are offered", () => {
    const { state } = expectOk(start(makeLobby(), "p1", makeQuestions(30)));
    expect(state.questions).toHaveLength(15);
  });

  it("starts with just the 2 required reserve questions", () => {
    const { state } = expectOk(start(makeLobby(), "p1", makeQuestions(12)));
    expect(state.questions.filter((q) => q.phase === "shootout")).toHaveLength(2);
  });

  it("rejects too few questions with notEnoughQuestions and the available count", () => {
    const result = start(makeLobby(), "p1", makeQuestions(11));
    expect(result).toMatchObject({ ok: false, code: "notEnoughQuestions" });
    expect(!result.ok && result.message).toContain("11 available");
  });

  it("only lets the host start", () => {
    expect(start(makeLobby(), "p2")).toEqual({ ok: false, code: "notHost" });
    expect(start(makeLobby(), "stranger")).toEqual({ ok: false, code: "notHost" });
  });

  it("can't start twice", () => {
    const { state } = expectOk(start(makeLobby()));
    expect(start(state)).toEqual({ ok: false, code: "gameAlreadyStarted" });
  });

  it("needs 2 players, unless solo starts are allowed", () => {
    expect(start(makeLobby(1))).toEqual({ ok: false, code: "notEnoughPlayers" });

    const solo = startGame(
      makeLobby(1),
      { playerId: "p1", questions: makeQuestions(12) },
      makeContext({ allowSoloStart: true }),
    );
    expect(solo.ok).toBe(true);
  });

  it("lets a spectating host start, but never counts them as a player", () => {
    // Host p1 spectates, so only p2 and p3 play.
    const { state, effects } = expectOk(start(makeLobby(3, {}, "spectator")));
    expect(state.status).toBe("inProgress");

    const questionNew = effects.find(
      (effect) => "event" in effect && effect.event === "question:new",
    );
    expect(questionNew).toMatchObject({ payload: { eligiblePlayerIds: ["p2", "p3"] } });
  });

  it("needs 2 players besides a spectating host", () => {
    expect(start(makeLobby(2, {}, "spectator"))).toEqual({ ok: false, code: "notEnoughPlayers" });
  });

  it("doesn't count players who left", () => {
    const lobby = makeLobby(2);
    lobby.players[1]!.status = "left";
    expect(start(lobby)).toEqual({ ok: false, code: "notEnoughPlayers" });
  });

  it("never changes the state it was given", () => {
    const lobby = makeLobby();
    const before = structuredClone(lobby);
    start(lobby);
    expect(lobby).toEqual(before);
  });

  it("tells everyone the game started, then sends the first question", () => {
    const { effects } = expectOk(start(makeLobby()));

    expect(effects.map((effect) => ("event" in effect ? effect.event : effect.type))).toEqual([
      "game:started",
      "question:new",
      "setTimer",
    ]);
    expect(effects[0]).toMatchObject({
      type: "broadcast",
      payload: { totalQuestions: 10, firstQuestionAt: START, stateVersion: 1 },
    });
  });

  it("sends a question:new with exactly the safe fields: no correct answer", () => {
    const { state, effects } = expectOk(start(makeLobby()));
    const questionNew = effects.find(
      (effect) => "event" in effect && effect.event === "question:new",
    );

    expect(questionNew).toEqual({
      type: "broadcast",
      event: "question:new",
      payload: {
        questionId: state.questions[0]!.id,
        phase: "main",
        number: 1,
        total: 10,
        shootoutQuestion: null,
        text: "Question 1?",
        options: state.questions[0]!.snapshot.options,
        startedAt: START,
        endsAt: START + 20_000,
        serverNow: START,
        eligiblePlayerIds: ["p1", "p2", "p3"],
        stateVersion: 2,
      },
    });
    const text = JSON.stringify(questionNew);
    expect(text).not.toContain("correctOptionId");
    expect(text).not.toContain("isCorrect");
    expect(text).not.toContain("explanation");
  });

  it("arms the deadline timer at endsAt plus the grace period, for this question", () => {
    const { state, effects } = expectOk(start(makeLobby()));

    expect(effects.at(-1)).toEqual({
      type: "setTimer",
      at: START + 20_000 + ANSWER_GRACE_MS,
      timer: { slot: "progress", kind: "questionDeadline", questionId: state.questions[0]!.id },
    });
  });
});

describe("submitAnswer", () => {
  // A started game with p1 (host), p2 and p3, on the first question.
  function startedGame(hostRole: "player" | "spectator" = "player") {
    const { state } = expectOk(
      startGame(
        makeLobby(3, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    );
    const question = state.questions[0]!;
    const wrongOptionId = question.snapshot.options.find(
      (option) => option.id !== question.snapshot.correctOptionId,
    )!.id;
    return { state, question, correctOptionId: question.snapshot.correctOptionId, wrongOptionId };
  }

  const answer = (
    state: RoomState,
    playerId: string,
    optionId: OptionId,
    { now = START + 5_000, questionId = state.questions[state.currentQuestionIndex]!.id } = {},
  ) => submitAnswer(state, { playerId, questionId, optionId }, makeContext({ now }));

  it("records a wrong answer and privately tells only that player they are locked out", () => {
    const { state, question, wrongOptionId } = startedGame();
    const result = expectOk(answer(state, "p2", wrongOptionId));

    expect(result.state.questions[0]!.attempts.p2).toEqual({
      optionId: wrongOptionId,
      correct: false,
      receivedAt: START + 5_000,
      responseTimeMs: 5_000,
    });
    expect(result.effects).toEqual([
      {
        type: "send",
        playerId: "p2",
        event: "answer:feedback",
        payload: { questionId: question.id, correct: false, lockedOut: true },
      },
    ]);
  });

  it("records a correct answer and privately tells only that player", () => {
    const { state, question, correctOptionId } = startedGame();
    const result = expectOk(answer(state, "p3", correctOptionId));

    expect(result.state.questions[0]!.attempts.p3?.correct).toBe(true);
    expect(result.effects).toEqual([
      {
        type: "send",
        playerId: "p3",
        event: "answer:feedback",
        payload: { questionId: question.id, correct: true, lockedOut: false },
      },
    ]);
  });

  it("allows only one answer per player per question", () => {
    const { state, wrongOptionId, correctOptionId } = startedGame();
    const after = expectOk(answer(state, "p2", wrongOptionId)).state;

    expect(answer(after, "p2", correctOptionId)).toEqual({ ok: false, code: "alreadyAnswered" });
  });

  it("locks out only the player who was wrong", () => {
    const { state, wrongOptionId, correctOptionId } = startedGame();
    const after = expectOk(answer(state, "p2", wrongOptionId)).state;

    expect(answer(after, "p3", correctOptionId).ok).toBe(true);
  });

  it("accepts an answer up to the deadline plus the grace period, and rejects it after", () => {
    const { state, question, wrongOptionId } = startedGame();
    const deadline = question.endsAt! + ANSWER_GRACE_MS;

    expect(answer(state, "p2", wrongOptionId, { now: deadline }).ok).toBe(true);
    expect(answer(state, "p2", wrongOptionId, { now: deadline + 1 })).toEqual({
      ok: false,
      code: "questionClosed",
    });
  });

  it("rejects an answer for a question that isn't the live one", () => {
    const { state, wrongOptionId } = startedGame();
    const nextId = state.questions[1]!.id;

    expect(answer(state, "p2", wrongOptionId, { questionId: nextId })).toEqual({
      ok: false,
      code: "questionClosed",
    });
    expect(answer(state, "p2", wrongOptionId, { questionId: "unknown" })).toEqual({
      ok: false,
      code: "questionClosed",
    });
  });

  it("rejects answers before the game starts", () => {
    expect(
      submitAnswer(
        makeLobby(),
        { playerId: "p2", questionId: "gq-1", optionId: "a" },
        makeContext(),
      ),
    ).toEqual({ ok: false, code: "questionClosed" });
  });

  it("rejects a spectating host with notPlaying", () => {
    const { state, correctOptionId } = startedGame("spectator");
    expect(answer(state, "p1", correctOptionId)).toEqual({ ok: false, code: "notPlaying" });
  });

  it("rejects a player who left, or an unknown player, with notPlaying", () => {
    const { state, correctOptionId } = startedGame();
    state.players[1]!.status = "left";

    expect(answer(state, "p2", correctOptionId)).toEqual({ ok: false, code: "notPlaying" });
    expect(answer(state, "stranger", correctOptionId)).toEqual({ ok: false, code: "notPlaying" });
  });

  it("never changes the state it was given", () => {
    const { state, wrongOptionId } = startedGame();
    const before = structuredClone(state);
    answer(state, "p2", wrongOptionId);
    expect(state).toEqual(before);
  });
});
