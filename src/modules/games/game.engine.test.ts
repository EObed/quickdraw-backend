import { describe, expect, it } from "vitest";
import {
  ABANDON_MS,
  abandonDue,
  ANSWER_GRACE_MS,
  buildRoomView,
  buildSnapshot,
  endGame,
  HOST_TRANSFER_MS,
  hostTransferDue,
  leave,
  LOBBY_IDLE_MS,
  lobbyExpired,
  playerDisconnected,
  playerJoined,
  playerReconnected,
  questionDeadlinePassed,
  rematch,
  RESTART_IDLE_MS,
  revealOver,
  serverRestarted,
  SHOOTOUT_INTRO_MS,
  shootoutIntroOver,
  startGame,
  submitAnswer,
} from "./game.engine.js";
import {
  makeContext,
  makeLobby,
  makeQuestions,
  seededRandom,
  START,
} from "./engine-test-helpers.js";
import type { Effect, EngineResult, OptionId, RoomState } from "./game.types.js";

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
    expect(result.effects[0]).toEqual({
      type: "send",
      playerId: "p3",
      event: "answer:feedback",
      payload: { questionId: question.id, correct: true, lockedOut: false },
    });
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

describe("closing a question", () => {
  const REVEAL_ENDS = START + 5_000 + 4_000;

  function startedGame(hostRole: "player" | "spectator" = "player") {
    const { state } = expectOk(
      startGame(
        makeLobby(3, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    );
    const question = state.questions[0]!;
    const correct = question.snapshot.correctOptionId;
    const wrong = question.snapshot.options.find((option) => option.id !== correct)!.id;
    return { state, question, correct, wrong };
  }

  const answer = (state: RoomState, playerId: string, optionId: OptionId, now = START + 5_000) =>
    expectOk(
      submitAnswer(
        state,
        { playerId, questionId: state.questions[0]!.id, optionId },
        makeContext({ now }),
      ),
    );

  const events = (effects: Effect[]) =>
    effects.map((effect) => ("event" in effect ? effect.event : effect.type));
  const closedCount = (effects: Effect[]) =>
    effects.filter((effect) => "event" in effect && effect.event === "question:closed").length;

  describe("by a correct answer", () => {
    it("gives the first correct answer 1 point and closes the question", () => {
      const { state, correct } = startedGame();
      const result = answer(state, "p3", correct);

      expect(result.state.questions[0]).toMatchObject({
        status: "answered",
        endReason: "correctAnswer",
        winnerPlayerId: "p3",
        endedAt: START + 5_000,
      });
      expect(result.state.players.map((p) => p.score)).toEqual([0, 0, 1]);
      expect(result.state).toMatchObject({ stage: "reveal", nextQuestionAt: REVEAL_ENDS });
    });

    it("tells the winner privately, then everyone that it closed, then waits out the reveal", () => {
      const { state, question, correct } = startedGame();
      const { effects } = answer(state, "p3", correct);

      expect(events(effects)).toEqual([
        "answer:feedback",
        "score:update",
        "question:closed",
        "setTimer",
      ]);
      expect(effects[1]).toEqual({
        type: "send",
        playerId: "p3",
        event: "score:update",
        payload: { score: 1, shootoutPoints: 0 },
      });
      expect(effects[2]).toEqual({
        type: "broadcast",
        event: "question:closed",
        payload: {
          questionId: question.id,
          endReason: "correctAnswer",
          correctOptionId: correct,
          explanation: "Because 1.",
          nextQuestionAt: REVEAL_ENDS,
          stateVersion: 3,
        },
      });
      expect(effects[3]).toEqual({
        type: "setTimer",
        at: REVEAL_ENDS,
        timer: { slot: "progress", kind: "revealOver" },
      });
    });

    it("never names the winner or sends scores to everyone (§24.1)", () => {
      const { state, correct } = startedGame();
      const { effects } = answer(state, "p3", correct);

      const broadcasts = JSON.stringify(effects.filter((effect) => effect.type === "broadcast"));
      expect(broadcasts).not.toContain("p3");
      expect(broadcasts).not.toContain("score");
      // Everything private goes to the winner alone.
      const sends = effects.filter((effect) => effect.type === "send");
      expect(sends.every((effect) => effect.playerId === "p3")).toBe(true);
    });

    it("gives only one winner when a second correct answer arrives just after", () => {
      const { state, correct } = startedGame();
      const after = answer(state, "p2", correct).state;

      const second = submitAnswer(
        after,
        { playerId: "p3", questionId: after.questions[0]!.id, optionId: correct },
        makeContext({ now: START + 5_001 }),
      );
      expect(second).toEqual({ ok: false, code: "questionClosed" });
      expect(after.players.map((p) => p.score)).toEqual([0, 1, 0]);
    });
  });

  describe("when everyone is locked out (G4)", () => {
    it("closes at once when the last connected player is wrong, with no points", () => {
      const { state, wrong } = startedGame();
      const afterTwo = answer(answer(state, "p1", wrong).state, "p2", wrong).state;
      expect(afterTwo.stage).toBe("question");

      const result = answer(afterTwo, "p3", wrong);
      expect(result.state.questions[0]).toMatchObject({
        status: "unanswered",
        endReason: "allLockedOut",
        winnerPlayerId: null,
      });
      expect(result.state.players.every((p) => p.score === 0)).toBe(true);
      expect(events(result.effects)).toEqual(["answer:feedback", "question:closed", "setTimer"]);
    });

    it("doesn't wait for a disconnected player", () => {
      const { state, wrong } = startedGame();
      state.players[2]!.connection = "disconnected";

      const result = answer(answer(state, "p1", wrong).state, "p2", wrong);
      expect(result.state.questions[0]!.endReason).toBe("allLockedOut");
    });

    it("doesn't wait for a spectating host or a player who left", () => {
      const spectated = startedGame("spectator");
      const afterP2 = answer(spectated.state, "p2", spectated.wrong).state;
      expect(answer(afterP2, "p3", spectated.wrong).state.questions[0]!.endReason).toBe(
        "allLockedOut",
      );

      const { state, wrong } = startedGame();
      state.players[2]!.status = "left";
      const afterP1 = answer(state, "p1", wrong).state;
      expect(answer(afterP1, "p2", wrong).state.questions[0]!.endReason).toBe("allLockedOut");
    });

    it("leaves it to the deadline when nobody is connected", () => {
      const { state, wrong } = startedGame();
      for (const player of state.players) player.connection = "disconnected";

      const result = answer(state, "p1", wrong);
      expect(result.state.stage).toBe("question");
      expect(closedCount(result.effects)).toBe(0);
    });
  });

  describe("at the deadline", () => {
    const AT_DEADLINE = START + 20_000 + ANSWER_GRACE_MS;
    const deadline = (state: RoomState, questionId = state.questions[0]!.id) =>
      expectOk(questionDeadlinePassed(state, { questionId }, makeContext({ now: AT_DEADLINE })));

    it("closes the question with nobody scoring", () => {
      const { state, correct } = startedGame();
      const result = deadline(state);

      expect(result.state.questions[0]).toMatchObject({
        status: "unanswered",
        endReason: "timeout",
        winnerPlayerId: null,
        endedAt: AT_DEADLINE,
      });
      expect(result.state.players.every((p) => p.score === 0)).toBe(true);
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "question:closed",
          payload: {
            questionId: state.questions[0]!.id,
            endReason: "timeout",
            correctOptionId: correct,
            explanation: "Because 1.",
            nextQuestionAt: AT_DEADLINE + 4_000,
            stateVersion: 3,
          },
        },
        {
          type: "setTimer",
          at: AT_DEADLINE + 4_000,
          timer: { slot: "progress", kind: "revealOver" },
        },
      ]);
    });

    it("is a no-op if a correct answer got there first", () => {
      const { state, correct } = startedGame();
      const answered = answer(state, "p2", correct).state;

      const result = deadline(answered);
      expect(result.state).toBe(answered);
      expect(result.effects).toEqual([]);
    });

    it("turns away an answer that arrives after it fired", () => {
      const { state, correct } = startedGame();
      const timedOut = deadline(state).state;

      const late = submitAnswer(
        timedOut,
        { playerId: "p2", questionId: timedOut.questions[0]!.id, optionId: correct },
        makeContext({ now: AT_DEADLINE }),
      );
      expect(late).toEqual({ ok: false, code: "questionClosed" });
    });

    it("ignores an old timer for a different question", () => {
      const { state } = startedGame();
      const result = deadline(state, "some-old-question");
      expect(result.state).toBe(state);
      expect(result.effects).toEqual([]);
    });

    it("never changes the state it was given", () => {
      const { state } = startedGame();
      const before = structuredClone(state);
      deadline(state);
      expect(state).toEqual(before);
    });
  });
});

describe("revealOver", () => {
  const ANSWERED_AT = START + 5_000;
  const REVEAL_ENDS = ANSWERED_AT + 4_000;

  // A game whose first question p2 has just answered correctly, so the reveal runs until REVEAL_ENDS.
  function inReveal() {
    const { state: started } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    );
    const first = started.questions[0]!;
    const { state } = expectOk(
      submitAnswer(
        started,
        { playerId: "p2", questionId: first.id, optionId: first.snapshot.correctOptionId },
        makeContext({ now: ANSWERED_AT }),
      ),
    );
    return state;
  }

  const reveal = (state: RoomState, now = REVEAL_ENDS) =>
    expectOk(revealOver(state, makeContext({ now })));

  it("shows the next question when the reveal ends", () => {
    const result = reveal(inReveal());

    expect(result.state).toMatchObject({
      stage: "question",
      currentQuestionIndex: 1,
      nextQuestionAt: null,
      lastActivityAt: REVEAL_ENDS,
    });
    expect(result.state.questions[1]).toMatchObject({
      status: "active",
      startedAt: REVEAL_ENDS,
      endsAt: REVEAL_ENDS + 20_000,
    });
    expect(result.effects).toEqual([
      {
        type: "broadcast",
        event: "question:new",
        payload: expect.objectContaining({
          questionId: result.state.questions[1]!.id,
          number: 2,
          total: 10,
          stateVersion: 4,
        }),
      },
      {
        type: "setTimer",
        at: REVEAL_ENDS + 20_000 + ANSWER_GRACE_MS,
        timer: {
          slot: "progress",
          kind: "questionDeadline",
          questionId: result.state.questions[1]!.id,
        },
      },
    ]);
  });

  it("never sends the next question before nextQuestionAt: an early timer is set again", () => {
    const state = inReveal();
    const result = reveal(state, REVEAL_ENDS - 1);

    expect(result.state).toBe(state);
    expect(result.effects).toEqual([
      { type: "setTimer", at: REVEAL_ENDS, timer: { slot: "progress", kind: "revealOver" } },
    ]);
  });

  it("ignores a reveal timer when there is no reveal", () => {
    const { state } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    );
    const result = reveal(state);
    expect(result.state).toBe(state);
    expect(result.effects).toEqual([]);
  });

  it("gives everyone a fresh attempt on the next question", () => {
    const next = reveal(inReveal()).state;
    const question = next.questions[1]!;

    // p2 already answered question 1, but question 2 is a new chance.
    const result = submitAnswer(
      next,
      { playerId: "p2", questionId: question.id, optionId: question.snapshot.correctOptionId },
      makeContext({ now: REVEAL_ENDS + 1_000 }),
    );
    expect(result.ok).toBe(true);
  });

  it("plays every main question in order, then never starts a reserved shootout question", () => {
    let { state } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(15) }, makeContext()),
    );
    const numbers: number[] = [1];

    for (let n = 1; n <= 10; n++) {
      const live = state.questions[state.currentQuestionIndex]!;
      state = expectOk(
        questionDeadlinePassed(
          state,
          { questionId: live.id },
          makeContext({ now: live.endsAt! + ANSWER_GRACE_MS }),
        ),
      ).state;
      const result = reveal(state, state.nextQuestionAt!);
      for (const effect of result.effects) {
        if ("event" in effect && effect.event === "question:new")
          numbers.push(effect.payload.number);
      }
      state = result.state;
    }

    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(
      state.questions.filter((q) => q.phase === "shootout").every((q) => q.status === "pending"),
    ).toBe(true);
  });

  it("never changes the state it was given", () => {
    const state = inReveal();
    const before = structuredClone(state);
    reveal(state);
    expect(state).toEqual(before);
  });
});

describe("finishing the game", () => {
  // Plays a 3-question game. winners[i] answers question i correctly; null lets it time out.
  // beforeQuestion(state, i) may change the state just before question i (e.g. someone leaves).
  // Returns the final state and every effect, in order.
  function playGame(
    winners: (string | null)[],
    {
      hostRole = "player" as "player" | "spectator",
      beforeQuestion = (_state: RoomState, _index: number) => {},
    } = {},
  ) {
    const started = expectOk(
      startGame(
        makeLobby(3, { questionCount: 3 }, hostRole),
        { playerId: "p1", questions: makeQuestions(5) },
        makeContext(),
      ),
    );
    let state = started.state;
    const effects = [...started.effects];

    winners.forEach((winner, index) => {
      beforeQuestion(state, index);
      const live = state.questions[state.currentQuestionIndex]!;
      const closed = expectOk(
        winner
          ? submitAnswer(
              state,
              { playerId: winner, questionId: live.id, optionId: live.snapshot.correctOptionId },
              makeContext({ now: live.startedAt! + 1_000 }),
            )
          : questionDeadlinePassed(
              state,
              { questionId: live.id },
              makeContext({ now: live.endsAt! + ANSWER_GRACE_MS }),
            ),
      );
      const next = expectOk(
        revealOver(closed.state, makeContext({ now: closed.state.nextQuestionAt! })),
      );
      state = next.state;
      effects.push(...closed.effects, ...next.effects);
    });
    return { state, effects };
  }

  // The game:finished payload, if there was one.
  function finished(effects: Effect[]) {
    for (const effect of effects) {
      if (effect.type === "broadcast" && effect.event === "game:finished") return effect.payload;
    }
    return undefined;
  }

  it("runs a whole game and gives the win to the single top scorer", () => {
    const { state, effects } = playGame(["p2", "p2", "p3"]);

    expect(state).toMatchObject({
      status: "finished",
      stage: "results",
      endReason: "completed",
      decidedBy: "score",
      nextQuestionAt: null,
    });
    expect(finished(effects)).toEqual({
      endReason: "completed",
      decidedBy: "score",
      winnerIds: ["p2"],
      standings: [
        { playerId: "p2", displayName: "Player 2", score: 2, status: "active", wins: 1 },
        { playerId: "p3", displayName: "Player 3", score: 1, status: "active", wins: 0 },
        { playerId: "p1", displayName: "Player 1", score: 0, status: "active", wins: 0 },
      ],
      shootout: null,
      stateVersion: state.stateVersion,
    });
    // The results are the last thing sent: no more questions or timers.
    expect(effects.at(-1)).toMatchObject({ event: "game:finished" });
  });

  it("lists level players in join order", () => {
    const { effects } = playGame(["p3", "p3", null]);
    expect(finished(effects)?.standings.map((s) => s.playerId)).toEqual(["p3", "p1", "p2"]);
  });

  it("never ranks a spectating host", () => {
    const { effects } = playGame(["p2", "p2", "p3"], { hostRole: "spectator" });
    expect(finished(effects)?.standings.map((s) => s.playerId)).toEqual(["p2", "p3"]);
  });

  it("keeps a leaver's points in the standings, but they can't win", () => {
    // p2 wins two questions, then leaves before the last one, which p3 wins.
    const { effects } = playGame(["p2", "p2", "p3"], {
      beforeQuestion: (state, index) => {
        if (index === 2) state.players[1]!.status = "left";
      },
    });

    expect(finished(effects)).toMatchObject({
      winnerIds: ["p3"],
      standings: [
        { playerId: "p2", score: 2, status: "left" },
        { playerId: "p3", score: 1, status: "active" },
        { playerId: "p1", score: 0, status: "active" },
      ],
    });
  });

  it("doesn't finish when players are level at the top: the shootout decides (Phase 3.5)", () => {
    const tied = playGame(["p2", "p3", null]);
    expect(tied.state.status).toBe("inProgress");
    expect(finished(tied.effects)).toBeUndefined();

    // Everyone on 0 is a tie too (decided 2026-12-11).
    const scoreless = playGame([null, null, null]);
    expect(scoreless.state.status).toBe("inProgress");
    expect(finished(scoreless.effects)).toBeUndefined();
  });

  it("sends no scores and never names a winner to the room before game:finished (§24.1)", () => {
    const { effects } = playGame(["p2", "p3", "p2"]);
    const beforeResults = effects.slice(0, -1);

    for (const effect of beforeResults) {
      if (effect.type === "broadcast") {
        const text = JSON.stringify(effect.payload);
        expect(text).not.toContain("score");
        // Only question:new lists player ids (who may answer), never who won.
        if (effect.event !== "question:new") expect(text).not.toMatch(/"p\d"/);
      }
    }
    // Each private score goes to that question's winner only.
    const scoreUpdates = beforeResults.filter(
      (effect) => effect.type === "send" && effect.event === "score:update",
    );
    expect(scoreUpdates.map((effect) => effect.type === "send" && effect.playerId)).toEqual([
      "p2",
      "p3",
      "p2",
    ]);
  });
});

describe("endGame", () => {
  const ENDED_AT = START + 10_000;

  // A 10-question game where p2 has won question 1 and question 2 is live.
  function midGame(hostRole: "player" | "spectator" = "player") {
    const { state: started } = expectOk(
      startGame(
        makeLobby(3, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    );
    const first = started.questions[0]!;
    const { state: inReveal } = expectOk(
      submitAnswer(
        started,
        { playerId: "p2", questionId: first.id, optionId: first.snapshot.correctOptionId },
        makeContext({ now: START + 1_000 }),
      ),
    );
    const { state } = expectOk(
      revealOver(inReveal, makeContext({ now: inReveal.nextQuestionAt! })),
    );
    return { state, inReveal };
  }

  const end = (state: RoomState, playerId = "p1") =>
    endGame(state, { playerId }, makeContext({ now: ENDED_AT }));

  it("closes the live question and goes straight to the results, with the scores so far", () => {
    const { state } = midGame();
    const result = expectOk(end(state));

    expect(result.state).toMatchObject({
      status: "finished",
      stage: "results",
      endReason: "hostEnded",
      decidedBy: "score",
      endedAt: ENDED_AT,
    });
    expect(result.state.questions[1]).toMatchObject({
      status: "unanswered",
      endReason: "gameEnded",
      endedAt: ENDED_AT,
    });
    // Questions never reached stay unplayed.
    expect(result.state.questions.slice(2).every((q) => q.status === "pending")).toBe(true);

    // No question:closed and no reveal: the timer is cancelled and the results follow at once.
    expect(result.effects).toEqual([
      { type: "clearTimer", slot: "progress" },
      {
        type: "broadcast",
        event: "game:finished",
        payload: {
          endReason: "hostEnded",
          decidedBy: "score",
          winnerIds: ["p2"],
          standings: [
            { playerId: "p2", displayName: "Player 2", score: 1, status: "active", wins: 1 },
            { playerId: "p1", displayName: "Player 1", score: 0, status: "active", wins: 0 },
            { playerId: "p3", displayName: "Player 3", score: 0, status: "active", wins: 0 },
          ],
          shootout: null,
          stateVersion: result.state.stateVersion,
        },
      },
    ]);
  });

  it("also ends the game during a reveal, skipping the rest of it", () => {
    const { inReveal } = midGame();
    const result = expectOk(end(inReveal));

    expect(result.state).toMatchObject({
      status: "finished",
      stage: "results",
      nextQuestionAt: null,
    });
    // The question had already closed with a winner; that doesn't change.
    expect(result.state.questions[0]).toMatchObject({
      status: "answered",
      endReason: "correctAnswer",
    });
    expect(result.effects.map((e) => ("event" in e ? e.event : e.type))).toEqual([
      "clearTimer",
      "game:finished",
    ]);
  });

  it("lets a spectating host end the game", () => {
    const { state } = midGame("spectator");
    expect(expectOk(end(state)).state.status).toBe("finished");
  });

  it("only lets the host end the game", () => {
    const { state } = midGame();
    expect(end(state, "p2")).toEqual({ ok: false, code: "notHost" });
    expect(end(state, "stranger")).toEqual({ ok: false, code: "notHost" });
  });

  it("changes nothing in the lobby or after the game has finished", () => {
    const lobby = makeLobby();
    expect(expectOk(end(lobby))).toEqual({ ok: true, state: lobby, effects: [] });

    const finishedState = expectOk(end(midGame().state)).state;
    expect(expectOk(end(finishedState))).toEqual({ ok: true, state: finishedState, effects: [] });
  });

  it("turns away answers and ignores old timers after the end", () => {
    const { state } = midGame();
    const live = state.questions[1]!;
    const ended = expectOk(end(state)).state;

    expect(
      submitAnswer(
        ended,
        { playerId: "p3", questionId: live.id, optionId: live.snapshot.correctOptionId },
        makeContext({ now: ENDED_AT + 1 }),
      ),
    ).toEqual({ ok: false, code: "questionClosed" });

    const lateDeadline = expectOk(
      questionDeadlinePassed(ended, { questionId: live.id }, makeContext({ now: live.endsAt! })),
    );
    expect(lateDeadline).toEqual({ ok: true, state: ended, effects: [] });
    expect(expectOk(revealOver(ended, makeContext({ now: ENDED_AT + 60_000 })))).toEqual({
      ok: true,
      state: ended,
      effects: [],
    });
  });

  it("doesn't finish when players are level at the top: the shootout decides (Phase 3.5)", () => {
    // Nobody has scored yet, so everyone is level on 0.
    const { state: started } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    );
    const result = expectOk(end(started));
    expect(result.state.status).toBe("inProgress");
    expect(result.effects.some((e) => "event" in e && e.event === "game:finished")).toBe(false);
  });

  it("never changes the state it was given", () => {
    const { state } = midGame();
    const before = structuredClone(state);
    end(state);
    expect(state).toEqual(before);
  });
});

describe("leave", () => {
  const LEFT_AT = START + 3_000;
  const leaveRoom = (state: RoomState, playerId: string) =>
    expectOk(leave(state, { playerId }, makeContext({ now: LEFT_AT })));
  const events = (effects: Effect[]) =>
    effects.map((effect) => ("event" in effect ? effect.event : effect.type));

  function startedGame(playerCount = 3, hostRole: "player" | "spectator" = "player") {
    return expectOk(
      startGame(
        makeLobby(playerCount, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    ).state;
  }

  describe("in the lobby", () => {
    it("removes the player and tells everyone", () => {
      const result = leaveRoom(makeLobby(3), "p2");

      expect(result.state.players.map((p) => p.id)).toEqual(["p1", "p3"]);
      expect(result.state.lastActivityAt).toBe(LEFT_AT);
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "room:playerLeft",
          payload: { playerId: "p2", stateVersion: 1 },
        },
      ]);
    });

    it("hands the host role to the earliest-joined connected player", () => {
      const lobby = makeLobby(3);
      lobby.players[1]!.connection = "disconnected";
      const result = leaveRoom(lobby, "p1");

      expect(result.state.hostPlayerId).toBe("p3");
      expect(result.state.players.map((p) => [p.id, p.isHost])).toEqual([
        ["p2", false],
        ["p3", true],
      ]);
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "room:playerLeft",
          payload: { playerId: "p1", stateVersion: 1 },
        },
        {
          type: "broadcast",
          event: "room:hostChanged",
          payload: { hostPlayerId: "p3", stateVersion: 2 },
        },
      ]);
    });

    it("hands the role to a disconnected player if nobody is connected", () => {
      const lobby = makeLobby(3);
      lobby.players[1]!.connection = "disconnected";
      lobby.players[2]!.connection = "disconnected";
      expect(leaveRoom(lobby, "p1").state.hostPlayerId).toBe("p2");
    });

    it("closes the room when the last person leaves", () => {
      const result = leaveRoom(makeLobby(1), "p1");

      expect(result.state).toMatchObject({
        status: "closed",
        players: [],
        hostPlayerId: null,
        endedAt: LEFT_AT,
      });
      expect(events(result.effects)).toEqual(["room:playerLeft"]);
    });
  });

  describe("during a game", () => {
    it("marks the player as left, keeps their score and tells everyone", () => {
      const state = startedGame();
      state.players[1]!.score = 2;
      const result = leaveRoom(state, "p2");

      expect(result.state.players[1]).toMatchObject({ id: "p2", status: "left", score: 2 });
      expect(result.state.status).toBe("inProgress");
      expect(events(result.effects)).toEqual(["room:playerLeft"]);
    });

    it("turns away the leaver's answers", () => {
      const state = leaveRoom(startedGame(), "p2").state;
      const live = state.questions[0]!;
      expect(
        submitAnswer(
          state,
          { playerId: "p2", questionId: live.id, optionId: live.snapshot.correctOptionId },
          makeContext({ now: LEFT_AT + 1 }),
        ),
      ).toEqual({ ok: false, code: "notPlaying" });
    });

    it("hands the host role on, even from a spectating host, to an answering player", () => {
      const result = leaveRoom(startedGame(3, "spectator"), "p1");

      expect(result.state.hostPlayerId).toBe("p2");
      expect(result.state.players[0]).toMatchObject({ status: "left", isHost: false });
      expect(events(result.effects)).toEqual(["room:playerLeft", "room:hostChanged"]);
    });

    it("closes the question when the leaver was the last one who hadn't answered (G4)", () => {
      let state = startedGame();
      const live = state.questions[0]!;
      const wrong = live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
      for (const playerId of ["p1", "p2"]) {
        state = expectOk(
          submitAnswer(
            state,
            { playerId, questionId: live.id, optionId: wrong },
            makeContext({ now: START + 1_000 }),
          ),
        ).state;
      }

      const result = leaveRoom(state, "p3");
      expect(result.state.questions[0]).toMatchObject({
        status: "unanswered",
        endReason: "allLockedOut",
      });
      expect(events(result.effects)).toEqual(["room:playerLeft", "question:closed", "setTimer"]);
    });

    it("keeps the game going while at least one player is left", () => {
      const state = leaveRoom(leaveRoom(startedGame(), "p2").state, "p3").state;
      expect(state).toMatchObject({ status: "inProgress", stage: "question" });
    });

    it("finishes the game as abandoned when every player has left", () => {
      let state = startedGame(2);
      state.players[1]!.score = 1;
      state = leaveRoom(state, "p2").state;
      const result = leaveRoom(state, "p1");

      expect(result.state).toMatchObject({
        status: "finished",
        stage: "results",
        endReason: "abandoned",
        hostPlayerId: null,
      });
      expect(result.state.questions[0]!.endReason).toBe("gameEnded");
      expect(events(result.effects)).toEqual(["room:playerLeft", "clearTimer", "game:finished"]);
      // Leavers can't win, so nobody does; the scores are still listed.
      expect(result.effects.at(-1)).toMatchObject({
        payload: {
          endReason: "abandoned",
          winnerIds: [],
          standings: [
            { playerId: "p2", score: 1, status: "left" },
            { playerId: "p1", score: 0, status: "left" },
          ],
        },
      });
    });

    it("finishes as abandoned when only a spectating host is left", () => {
      let state = startedGame(3, "spectator");
      state = leaveRoom(state, "p2").state;
      const result = leaveRoom(state, "p3");
      expect(result.state).toMatchObject({ status: "finished", endReason: "abandoned" });
    });
  });

  it("changes nothing when leaving twice", () => {
    const left = leaveRoom(startedGame(), "p2").state;
    expect(leaveRoom(left, "p2")).toEqual({ ok: true, state: left, effects: [] });
  });

  describe("after the game has finished", () => {
    // p2 has a point so there is a single winner and the game really finishes.
    function finished() {
      const scored = startedGame();
      scored.players[1]!.score = 1;
      const over = expectOk(endGame(scored, { playerId: "p1" }, makeContext())).state;
      expect(over.status).toBe("finished");
      return over;
    }

    it("marks the player as left and tells everyone, but keeps the results", () => {
      const over = finished();
      const result = leaveRoom(over, "p3");

      expect(result.state.status).toBe("finished");
      expect(result.state.players.find((p) => p.id === "p3")?.status).toBe("left");
      expect(result.state.players.map((p) => p.wins)).toEqual([0, 1, 0]);
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "room:playerLeft",
          payload: { playerId: "p3", stateVersion: over.stateVersion + 1 },
        },
      ]);
    });

    it("hands the host role on, so someone else can start a rematch", () => {
      const result = leaveRoom(finished(), "p1");
      expect(result.state.hostPlayerId).toBe("p2");
      expect(result.effects.map((e) => e.type === "broadcast" && e.event)).toEqual([
        "room:playerLeft",
        "room:hostChanged",
      ]);
    });
  });

  it("never changes the state it was given", () => {
    const state = startedGame();
    const before = structuredClone(state);
    leave(state, { playerId: "p1" }, makeContext());
    expect(state).toEqual(before);
  });
});

describe("disconnects and host transfer", () => {
  const DROPPED_AT = START + 2_000;
  const ctxAt = (now: number) => makeContext({ now });
  const events = (effects: Effect[]) =>
    effects.map((effect) => ("event" in effect ? effect.event : effect.type));

  const disconnect = (state: RoomState, playerId: string, now = DROPPED_AT) =>
    expectOk(playerDisconnected(state, { playerId }, ctxAt(now)));
  const reconnect = (state: RoomState, playerId: string, now = DROPPED_AT + 10_000) =>
    expectOk(playerReconnected(state, { playerId }, ctxAt(now)));
  const transferDue = (
    state: RoomState,
    hostPlayerId = "p1",
    now = DROPPED_AT + HOST_TRANSFER_MS,
  ) => expectOk(hostTransferDue(state, { hostPlayerId }, ctxAt(now)));

  function startedGame(hostRole: "player" | "spectator" = "player") {
    return expectOk(
      startGame(
        makeLobby(3, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    ).state;
  }

  describe("playerDisconnected", () => {
    it("marks the player disconnected, keeps them in the room and tells everyone", () => {
      const result = disconnect(makeLobby(3), "p2");

      expect(result.state.players[1]).toMatchObject({
        connection: "disconnected",
        disconnectedAt: DROPPED_AT,
        status: "active",
      });
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "room:playerDisconnected",
          payload: { playerId: "p2", stateVersion: 1 },
        },
      ]);
    });

    it("gives a disconnected host 60 seconds before the role moves on", () => {
      const result = disconnect(makeLobby(3), "p1");

      expect(result.state.hostPlayerId).toBe("p1");
      expect(result.effects.at(-1)).toEqual({
        type: "setTimer",
        at: DROPPED_AT + HOST_TRANSFER_MS,
        timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: "p1" },
      });
    });

    it("closes the question when the last player yet to answer drops (G4)", () => {
      let state = startedGame();
      const live = state.questions[0]!;
      const wrong = live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
      for (const playerId of ["p2", "p3"]) {
        state = expectOk(
          submitAnswer(
            state,
            { playerId, questionId: live.id, optionId: wrong },
            ctxAt(START + 1_000),
          ),
        ).state;
      }

      // p1 is also the host, so the transfer timer is set before the question closes.
      const result = disconnect(state, "p1");
      expect(result.state.questions[0]!.endReason).toBe("allLockedOut");
      expect(events(result.effects)).toEqual([
        "room:playerDisconnected",
        "setTimer",
        "question:closed",
        "setTimer",
      ]);
    });

    it("leaves the question to the deadline when everyone has dropped", () => {
      let state = startedGame();
      for (const playerId of ["p1", "p2", "p3"]) state = disconnect(state, playerId).state;
      expect(state.stage).toBe("question");
      expect(state.questions[0]!.status).toBe("active");
    });

    it("changes nothing if they are already disconnected or have left", () => {
      const dropped = disconnect(makeLobby(3), "p2").state;
      expect(disconnect(dropped, "p2")).toEqual({ ok: true, state: dropped, effects: [] });

      const left = expectOk(leave(startedGame(), { playerId: "p2" }, makeContext())).state;
      expect(disconnect(left, "p2")).toEqual({ ok: true, state: left, effects: [] });
    });
  });

  describe("on the results (so someone can start a rematch)", () => {
    // p2 has a point so there is a single winner and the game really finishes.
    function finishedGame() {
      const scored = startedGame();
      scored.players[1]!.score = 1;
      const over = expectOk(endGame(scored, { playerId: "p1" }, makeContext())).state;
      expect(over.status).toBe("finished");
      return over;
    }

    it("marks a dropped player and starts the host's 60-second timer, but no abandon timer", () => {
      const dropped = disconnect(finishedGame(), "p1");
      expect(dropped.state.players[0]).toMatchObject({
        connection: "disconnected",
        disconnectedAt: DROPPED_AT,
      });
      expect(dropped.effects).toEqual([
        expect.objectContaining({ event: "room:playerDisconnected" }),
        {
          type: "setTimer",
          at: DROPPED_AT + HOST_TRANSFER_MS,
          timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: "p1" },
        },
      ]);
    });

    it("hands the role to the earliest-joined connected player when the timer fires", () => {
      const dropped = disconnect(finishedGame(), "p1").state;
      const result = transferDue(dropped);
      expect(result.state.hostPlayerId).toBe("p2");
      expect(events(result.effects)).toEqual(["room:hostChanged"]);
    });

    it("keeps the role for a host who comes back in time", () => {
      const back = reconnect(disconnect(finishedGame(), "p1").state, "p1");
      expect(back.state.hostPlayerId).toBe("p1");
      expect(back.effects).toContainEqual({ type: "clearTimer", slot: "hostTransfer" });
    });

    it("with nobody else there, sets no new timer; the next player back takes the role", () => {
      let state = finishedGame();
      state = disconnect(state, "p2").state;
      state = disconnect(state, "p3").state;
      state = disconnect(state, "p1").state;

      const due = transferDue(state);
      expect(due).toEqual({ ok: true, state, effects: [] });

      // Too soon: the host still has time to come back.
      expect(reconnect(state, "p3", DROPPED_AT + 1_000).state.hostPlayerId).toBe("p1");
      const back = reconnect(state, "p3", DROPPED_AT + HOST_TRANSFER_MS);
      expect(back.state.hostPlayerId).toBe("p3");
      expect(events(back.effects)).toEqual([
        "room:playerReconnected",
        "clearTimer",
        "room:hostChanged",
      ]);
    });
  });

  describe("playerReconnected", () => {
    it("marks the player connected again and tells everyone", () => {
      const dropped = disconnect(makeLobby(3), "p2").state;
      const result = reconnect(dropped, "p2");

      expect(result.state.players[1]).toMatchObject({
        connection: "connected",
        disconnectedAt: null,
      });
      expect(result.effects).toEqual([
        {
          type: "broadcast",
          event: "room:playerReconnected",
          payload: { playerId: "p2", stateVersion: 2 },
        },
      ]);
    });

    it("lets a host who comes back in time keep the role", () => {
      const back = reconnect(disconnect(makeLobby(3), "p1").state, "p1");

      expect(back.effects.at(-1)).toEqual({ type: "clearTimer", slot: "hostTransfer" });
      // Even if the cleared timer still fires, it does nothing.
      expect(transferDue(back.state)).toEqual({ ok: true, state: back.state, effects: [] });
      expect(back.state.hostPlayerId).toBe("p1");
    });

    it("changes nothing for a player who is already connected", () => {
      const lobby = makeLobby(3);
      expect(reconnect(lobby, "p2")).toEqual({ ok: true, state: lobby, effects: [] });
    });
  });

  describe("hostTransferDue", () => {
    it("hands the role to the earliest-joined connected answering player", () => {
      let lobby = disconnect(makeLobby(3), "p2").state;
      lobby = disconnect(lobby, "p1").state;
      const result = transferDue(lobby);

      expect(result.state.hostPlayerId).toBe("p3");
      expect(result.state.players.map((p) => p.isHost)).toEqual([false, false, true]);
      expect(events(result.effects)).toEqual(["room:hostChanged"]);
    });

    it("works mid-game, and a spectating host is replaced by an answering player", () => {
      const state = disconnect(startedGame("spectator"), "p1").state;
      const result = transferDue(state);
      expect(result.state.hostPlayerId).toBe("p2");
      expect(result.state.status).toBe("inProgress");
    });

    it("brings the old host back as a normal player", () => {
      const replaced = transferDue(disconnect(makeLobby(3), "p1").state).state;
      const back = reconnect(replaced, "p1", DROPPED_AT + HOST_TRANSFER_MS + 5_000);

      expect(back.state.hostPlayerId).toBe("p2");
      expect(back.state.players[0]).toMatchObject({ isHost: false, connection: "connected" });
      expect(events(back.effects)).toEqual(["room:playerReconnected"]);
    });

    it("keeps the host and waits another 60 seconds if nobody else is connected", () => {
      let lobby = makeLobby(3);
      for (const playerId of ["p2", "p3", "p1"]) lobby = disconnect(lobby, playerId).state;
      const result = transferDue(lobby);

      expect(result.state).toBe(lobby);
      expect(result.effects).toEqual([
        {
          type: "setTimer",
          at: DROPPED_AT + 2 * HOST_TRANSFER_MS,
          timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: "p1" },
        },
      ]);
    });

    it("ignores a timer for someone who is no longer the host", () => {
      const lobby = makeLobby(3);
      expect(transferDue(lobby, "p2")).toEqual({ ok: true, state: lobby, effects: [] });
    });
  });

  it("never changes the state it was given", () => {
    const state = startedGame();
    const before = structuredClone(state);
    playerDisconnected(state, { playerId: "p1" }, makeContext());
    playerReconnected(state, { playerId: "p2" }, makeContext());
    hostTransferDue(state, { hostPlayerId: "p1" }, makeContext());
    expect(state).toEqual(before);
  });
});

describe("the 10-minute abandon rule", () => {
  const ABANDON_TIMER = { slot: "abandon", kind: "abandon" } as const;
  const ctxAt = (now: number) => makeContext({ now });
  const disconnect = (state: RoomState, playerId: string, now = START + 1_000) =>
    expectOk(playerDisconnected(state, { playerId }, ctxAt(now)));
  const dropAll = (state: RoomState, ids: string[]) =>
    ids.reduce((s, id) => disconnect(s, id).state, state);

  function startedGame(hostRole: "player" | "spectator" = "player") {
    return expectOk(
      startGame(
        makeLobby(3, {}, hostRole),
        { playerId: "p1", questions: makeQuestions(12) },
        makeContext(),
      ),
    ).state;
  }

  it("starts a 10-minute timer when the last connected person drops", () => {
    const twoGone = dropAll(makeLobby(3), ["p1", "p2"]);
    const result = disconnect(twoGone, "p3", START + 5_000);

    expect(result.effects).toContainEqual({
      type: "setTimer",
      at: START + 5_000 + ABANDON_MS,
      timer: ABANDON_TIMER,
    });
  });

  it("doesn't start it while anyone is still connected", () => {
    const result = disconnect(makeLobby(3), "p2");
    expect(result.effects.some((e) => e.type === "setTimer" && e.timer.slot === "abandon")).toBe(
      false,
    );
  });

  it("counts a connected spectating host as someone still there", () => {
    const players = dropAll(startedGame("spectator"), ["p2", "p3"]);
    // Only the big screen (p1) is connected: no abandon timer, and its own timer check agrees.
    expect(expectOk(abandonDue(players, ctxAt(START + ABANDON_MS))).state).toBe(players);

    const result = disconnect(players, "p1");
    expect(result.effects).toContainEqual(expect.objectContaining({ timer: ABANDON_TIMER }));
  });

  it("starts it when the last connected person leaves and only disconnected players remain", () => {
    const lobby = disconnect(makeLobby(2), "p2").state;
    const result = expectOk(leave(lobby, { playerId: "p1" }, ctxAt(START + 2_000)));

    expect(result.state.status).toBe("waiting");
    expect(result.effects).toContainEqual({
      type: "setTimer",
      at: START + 2_000 + ABANDON_MS,
      timer: ABANDON_TIMER,
    });
  });

  it("cancels the timer when someone comes back", () => {
    const empty = dropAll(makeLobby(3), ["p1", "p2", "p3"]);
    const back = expectOk(playerReconnected(empty, { playerId: "p2" }, ctxAt(START + 60_000)));
    expect(back.effects).toContainEqual({ type: "clearTimer", slot: "abandon" });

    // A second person coming back has nothing more to cancel.
    const again = expectOk(
      playerReconnected(back.state, { playerId: "p3" }, ctxAt(START + 61_000)),
    );
    expect(again.effects.some((e) => e.type === "clearTimer" && e.slot === "abandon")).toBe(false);

    // And if the old timer fires anyway, it does nothing.
    expect(expectOk(abandonDue(back.state, ctxAt(START + ABANDON_MS))).state).toBe(back.state);
  });

  it("closes a lobby when the timer runs out", () => {
    const empty = dropAll(makeLobby(3), ["p1", "p2", "p3"]);
    const result = expectOk(abandonDue(empty, ctxAt(START + 1_000 + ABANDON_MS)));

    expect(result.state).toMatchObject({ status: "closed", endedAt: START + 1_000 + ABANDON_MS });
    expect(result.effects).toEqual([]);
  });

  it("stops a game as abandoned when the timer runs out, ranked on the scores so far", () => {
    const game = startedGame();
    game.players[2]!.score = 2;
    const empty = dropAll(game, ["p1", "p2", "p3"]);
    const result = expectOk(abandonDue(empty, ctxAt(START + 1_000 + ABANDON_MS)));

    expect(result.state).toMatchObject({ status: "finished", endReason: "abandoned" });
    expect(result.state.questions[0]!.endReason).toBe("gameEnded");
    expect(result.effects.map((e) => ("event" in e ? e.event : e.type))).toEqual([
      "clearTimer",
      "game:finished",
    ]);
    // They only disconnected, they didn't leave, so the top scorer still wins.
    expect(result.effects.at(-1)).toMatchObject({
      payload: { endReason: "abandoned", winnerIds: ["p3"] },
    });
  });

  it("does nothing after the game has finished", () => {
    const game = startedGame();
    game.players[1]!.score = 1;
    const over = expectOk(endGame(game, { playerId: "p1" }, makeContext())).state;
    expect(expectOk(abandonDue(over, ctxAt(START + ABANDON_MS))).state).toBe(over);
  });

  it("never changes the state it was given", () => {
    const empty = dropAll(startedGame(), ["p1", "p2", "p3"]);
    const before = structuredClone(empty);
    abandonDue(empty, makeContext());
    expect(empty).toEqual(before);
  });
});

describe("playerJoined", () => {
  const p4 = { id: "p4", displayName: "Player 4", joinOrder: 4 };
  const join = (state: RoomState) => expectOk(playerJoined(state, { player: p4 }, makeContext()));

  it("adds the player to the lobby as a connected, answering player", () => {
    const result = join(makeLobby(3));

    expect(result.state.players[3]).toMatchObject({
      ...p4,
      isHost: false,
      role: "player",
      score: 0,
      status: "active",
      connection: "connected",
    });
    expect(result.effects).toEqual([
      {
        type: "broadcast",
        event: "room:playerJoined",
        payload: { playerId: "p4", displayName: "Player 4", stateVersion: 1 },
      },
    ]);
  });

  it("cancels the abandon timer when someone joins an empty-looking lobby", () => {
    const lobby = makeLobby(1);
    lobby.players[0]!.connection = "disconnected";
    expect(join(lobby).effects).toContainEqual({ type: "clearTimer", slot: "abandon" });
  });

  it("changes nothing once the game has started, or for a player already there", () => {
    const started = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    ).state;
    expect(join(started)).toEqual({ ok: true, state: started, effects: [] });

    const joined = join(makeLobby(3)).state;
    expect(join(joined)).toEqual({ ok: true, state: joined, effects: [] });
  });
});

describe("shootout: starting it", () => {
  // A game of `winners.length` questions for `players` players. winners[i] answers question i correctly; null lets it
  // time out. Returns the state after the last reveal and all effects from that last step on.
  function playMain(
    winners: (string | null)[],
    {
      players = 3,
      questionCount = winners.length,
      hostRole = "player" as "player" | "spectator",
      bankSize = winners.length + 5,
      beforeLast = (_state: RoomState) => {},
    } = {},
  ) {
    let { state } = expectOk(
      startGame(
        makeLobby(players, { questionCount }, hostRole),
        { playerId: "p1", questions: makeQuestions(bankSize) },
        makeContext(),
      ),
    );
    let effects: Effect[] = [];
    winners.forEach((winner, index) => {
      if (index === winners.length - 1) beforeLast(state);
      const live = state.questions[state.currentQuestionIndex]!;
      const closed = expectOk(
        winner
          ? submitAnswer(
              state,
              { playerId: winner, questionId: live.id, optionId: live.snapshot.correctOptionId },
              makeContext({ now: live.startedAt! + 1_000 }),
            )
          : questionDeadlinePassed(
              state,
              { questionId: live.id },
              makeContext({ now: live.endsAt! + ANSWER_GRACE_MS }),
            ),
      );
      const next = expectOk(
        revealOver(closed.state, makeContext({ now: closed.state.nextQuestionAt! })),
      );
      state = next.state;
      effects = next.effects;
    });
    return { state, effects };
  }

  const contendersOf = (state: RoomState) =>
    state.players.filter((p) => p.shootoutStatus === "contender").map((p) => p.id);

  it("starts a shootout among the players level at the top, with a 3-second intro", () => {
    // p2 and p3 have 1 point each; p1 has none.
    const { state, effects } = playMain(["p2", "p3", null]);
    const startedAt = state.lastActivityAt;

    expect(state).toMatchObject({
      status: "inProgress",
      phase: "shootout",
      stage: "shootoutIntro",
      nextQuestionAt: startedAt + SHOOTOUT_INTRO_MS,
    });
    expect(contendersOf(state)).toEqual(["p2", "p3"]);
    // Main-game scores don't change.
    expect(state.players.map((p) => p.score)).toEqual([0, 1, 1]);
    expect(effects).toEqual([
      {
        type: "broadcast",
        event: "shootout:started",
        payload: {
          contenderIds: ["p2", "p3"],
          tiedScore: 1,
          winsNeeded: 2,
          maxQuestions: 5,
          firstQuestionAt: startedAt + SHOOTOUT_INTRO_MS,
          stateVersion: state.stateVersion,
        },
      },
      {
        type: "setTimer",
        at: startedAt + SHOOTOUT_INTRO_MS,
        timer: { slot: "progress", kind: "shootoutIntroOver" },
      },
    ]);
  });

  it("puts everyone in the shootout when everyone ends on 0", () => {
    expect(contendersOf(playMain([null, null, null]).state)).toEqual(["p1", "p2", "p3"]);
  });

  it("handles 3- and 4-way ties", () => {
    expect(contendersOf(playMain(["p1", "p2", "p3"]).state)).toEqual(["p1", "p2", "p3"]);

    // 5 players, 4 questions: p1–p4 each win one, p5 none.
    const fourWay = playMain(["p1", "p2", "p3", "p4"], { players: 5, bankSize: 9 });
    expect(contendersOf(fourWay.state)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("never makes a spectating host or a player who left a contender", () => {
    const spectated = playMain([null, null, null], { hostRole: "spectator" });
    expect(contendersOf(spectated.state)).toEqual(["p2", "p3"]);

    const withLeaver = playMain([null, null, null], {
      beforeLast: (state) => {
        state.players[2]!.status = "left";
      },
    });
    expect(contendersOf(withLeaver.state)).toEqual(["p1", "p2"]);
  });

  it("says how many shootout questions there really are when fewer than 5 were reserved", () => {
    const { effects } = playMain(["p2", "p3", null], { bankSize: 5 });
    expect(effects[0]).toMatchObject({ event: "shootout:started", payload: { maxQuestions: 2 } });
  });

  it("goes straight to the shootout intro when the host ends a tied game", () => {
    const { state: started } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    );
    const result = expectOk(
      endGame(started, { playerId: "p1" }, makeContext({ now: START + 1_000 })),
    );

    expect(result.state).toMatchObject({ phase: "shootout", stage: "shootoutIntro" });
    expect(result.effects.map((e) => ("event" in e ? e.event : e.type))).toEqual([
      "clearTimer",
      "shootout:started",
      "setTimer",
    ]);
  });

  describe("after the intro", () => {
    const afterIntro = () => {
      const { state } = playMain(["p2", "p3", null]);
      return expectOk(shootoutIntroOver(state, makeContext({ now: state.nextQuestionAt! })));
    };

    it("shows the first shootout question to everyone, with only the contenders able to answer", () => {
      const { state, effects } = afterIntro();
      const first = state.questions[3]!;

      expect(state).toMatchObject({
        stage: "question",
        currentQuestionIndex: 3,
        nextQuestionAt: null,
      });
      expect(first).toMatchObject({ phase: "shootout", shootoutQuestion: 1, status: "active" });
      expect(effects[0]).toMatchObject({
        event: "question:new",
        payload: {
          phase: "shootout",
          shootoutQuestion: 1,
          number: 1,
          total: 5,
          eligiblePlayerIds: ["p2", "p3"],
        },
      });
    });

    it("never shows it early: an early intro timer is set again", () => {
      const { state } = playMain(["p2", "p3", null]);
      const early = expectOk(
        shootoutIntroOver(state, makeContext({ now: state.nextQuestionAt! - 1 })),
      );

      expect(early.state).toBe(state);
      expect(early.effects).toEqual([
        {
          type: "setTimer",
          at: state.nextQuestionAt,
          timer: { slot: "progress", kind: "shootoutIntroOver" },
        },
      ]);
    });

    it("ignores an intro timer when there is no intro", () => {
      const lobby = makeLobby();
      expect(expectOk(shootoutIntroOver(lobby, makeContext()))).toEqual({
        ok: true,
        state: lobby,
        effects: [],
      });
    });

    it("turns away a non-contender with notInShootout and a spectator with notPlaying", () => {
      const { state } = afterIntro();
      const live = state.questions[3]!;
      const answerAs = (playerId: string) =>
        submitAnswer(
          state,
          { playerId, questionId: live.id, optionId: live.snapshot.correctOptionId },
          makeContext({ now: live.startedAt! + 1_000 }),
        );

      expect(answerAs("p1")).toEqual({ ok: false, code: "notInShootout" });

      const spectated = playMain([null, null, null], { hostRole: "spectator" }).state;
      const shown = expectOk(
        shootoutIntroOver(spectated, makeContext({ now: spectated.nextQuestionAt! })),
      );
      const q = shown.state.questions[3]!;
      expect(
        submitAnswer(
          shown.state,
          { playerId: "p1", questionId: q.id, optionId: q.snapshot.correctOptionId },
          makeContext({ now: q.startedAt! + 1_000 }),
        ),
      ).toEqual({ ok: false, code: "notPlaying" });
    });

    it("gives a correct contender a shootout point, told only to them, and leaves scores alone", () => {
      const { state } = afterIntro();
      const live = state.questions[3]!;
      const result = expectOk(
        submitAnswer(
          state,
          { playerId: "p3", questionId: live.id, optionId: live.snapshot.correctOptionId },
          makeContext({ now: live.startedAt! + 1_000 }),
        ),
      );

      expect(result.state.players[2]).toMatchObject({ score: 1, shootoutPoints: 1 });
      expect(result.effects[1]).toEqual({
        type: "send",
        playerId: "p3",
        event: "score:update",
        payload: { score: 1, shootoutPoints: 1 },
      });
      // The room hears only that the question closed: no names, no points.
      const broadcasts = JSON.stringify(result.effects.filter((e) => e.type === "broadcast"));
      expect(broadcasts).not.toContain("p3");
      expect(broadcasts).not.toContain("Points");
    });

    it("closes as all locked out once every contender is wrong, ignoring the watchers", () => {
      let { state } = afterIntro();
      const live = state.questions[3]!;
      const wrong = live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
      state = expectOk(
        submitAnswer(
          state,
          { playerId: "p2", questionId: live.id, optionId: wrong },
          makeContext({ now: live.startedAt! + 1_000 }),
        ),
      ).state;
      const result = expectOk(
        submitAnswer(
          state,
          { playerId: "p3", questionId: live.id, optionId: wrong },
          makeContext({ now: live.startedAt! + 2_000 }),
        ),
      );
      expect(result.state.questions[3]!.endReason).toBe("allLockedOut");
    });
  });
});

describe("shootout: playing it out", () => {
  // Reaches the first shootout question with `contenders` tied: a game of one question per contender,
  // each won by one contender, among `players` players. Then plays shootout questions: winners[i]
  // answers question i correctly, null lets it time out. Every close is followed by its reveal.
  // Returns the state and every effect from the shootout's start on.
  function playShootout(
    winners: (string | null)[],
    { contenders = ["p2", "p3"], players = 3, reserve = 5 } = {},
  ) {
    let { state } = expectOk(
      startGame(
        makeLobby(players, { questionCount: contenders.length }),
        { playerId: "p1", questions: makeQuestions(contenders.length + reserve) },
        makeContext(),
      ),
    );
    const effects: Effect[] = [];
    const play = (winner: string | null) => {
      const live = state.questions[state.currentQuestionIndex]!;
      const closed = expectOk(
        winner
          ? submitAnswer(
              state,
              { playerId: winner, questionId: live.id, optionId: live.snapshot.correctOptionId },
              makeContext({ now: live.startedAt! + 1_000 }),
            )
          : questionDeadlinePassed(
              state,
              { questionId: live.id },
              makeContext({ now: live.endsAt! + ANSWER_GRACE_MS }),
            ),
      );
      const next = expectOk(
        revealOver(closed.state, makeContext({ now: closed.state.nextQuestionAt! })),
      );
      state = next.state;
      return [...closed.effects, ...next.effects];
    };

    for (const contender of contenders) play(contender);
    expect(state.stage).toBe("shootoutIntro");
    const intro = expectOk(shootoutIntroOver(state, makeContext({ now: state.nextQuestionAt! })));
    state = intro.state;
    effects.push(...intro.effects);

    for (const winner of winners) effects.push(...play(winner));
    return { state, effects };
  }

  function shootoutFinished(effects: Effect[]) {
    for (const e of effects)
      if (e.type === "broadcast" && e.event === "shootout:finished") return e.payload;
    return undefined;
  }
  function gameFinished(effects: Effect[]) {
    for (const e of effects)
      if (e.type === "broadcast" && e.event === "game:finished") return e.payload;
    return undefined;
  }

  it("lets the first contender to 2 points win, then sends the shootout result and the final results", () => {
    const { state, effects } = playShootout(["p2", "p2"]);

    expect(state).toMatchObject({ status: "finished", stage: "results", decidedBy: "shootout" });
    expect(state.players.map((p) => p.shootoutStatus)).toEqual(["none", "winner", "contender"]);
    expect(shootoutFinished(effects)).toEqual({
      result: "won",
      winnerIds: ["p2"],
      points: { p2: 2, p3: 0 },
      questionsPlayed: 2,
      stateVersion: state.stateVersion - 1,
    });
    expect(gameFinished(effects)).toEqual({
      endReason: "completed",
      decidedBy: "shootout",
      winnerIds: ["p2"],
      // Main-game scores are unchanged by the shootout.
      standings: [
        { playerId: "p2", displayName: "Player 2", score: 1, status: "active", wins: 1 },
        { playerId: "p3", displayName: "Player 3", score: 1, status: "active", wins: 0 },
        { playerId: "p1", displayName: "Player 1", score: 0, status: "active", wins: 0 },
      ],
      shootout: { contenderIds: ["p2", "p3"], points: { p2: 2, p3: 0 }, questionsPlayed: 2 },
      stateVersion: state.stateVersion,
    });
    // The shootout result comes just before the final results, and nothing after.
    expect(effects.slice(-2).map((e) => ("event" in e ? e.event : e.type))).toEqual([
      "shootout:finished",
      "game:finished",
    ]);
  });

  it("shows the reveal after the winning point, before any results", () => {
    const { state, effects } = playShootout(["p2"]);
    const live = state.questions[state.currentQuestionIndex]!;
    const closed = expectOk(
      submitAnswer(
        state,
        { playerId: "p2", questionId: live.id, optionId: live.snapshot.correctOptionId },
        makeContext({ now: live.startedAt! + 1_000 }),
      ),
    );

    expect(closed.state.stage).toBe("reveal");
    expect(closed.effects.map((e) => ("event" in e ? e.event : e.type))).toEqual([
      "answer:feedback",
      "score:update",
      "question:closed",
      "setTimer",
    ]);
    expect(shootoutFinished([...effects, ...closed.effects])).toBeUndefined();
  });

  it("plays the guide's 4-way example: Kofi, nobody, Esi, Kofi → Kofi wins after 4", () => {
    // p2 = Kofi, p4 = Esi, among contenders p2–p5.
    const { effects } = playShootout(["p2", null, "p4", "p2"], {
      contenders: ["p2", "p3", "p4", "p5"],
      players: 5,
    });
    expect(shootoutFinished(effects)).toMatchObject({
      result: "won",
      winnerIds: ["p2"],
      points: { p2: 2, p3: 0, p4: 1, p5: 0 },
      questionsPlayed: 4,
    });
  });

  it("awards nobody a point for a question nobody gets", () => {
    const { state } = playShootout([null]);
    expect(state.players.map((p) => p.shootoutPoints)).toEqual([0, 0, 0]);
    expect(state.stage).toBe("question");
  });

  it("stops after 5 questions: the most points wins (the guide's 3-way example)", () => {
    const { effects } = playShootout(["p1", null, null, null, null], {
      contenders: ["p1", "p2", "p3"],
      players: 4,
    });
    expect(shootoutFinished(effects)).toMatchObject({
      result: "won",
      winnerIds: ["p1"],
      questionsPlayed: 5,
    });
    expect(gameFinished(effects)).toMatchObject({ decidedBy: "shootout", winnerIds: ["p1"] });
  });

  it("shares the win when the top is level after the last question", () => {
    const { state, effects } = playShootout(["p2", "p3", null, null, null]);

    expect(shootoutFinished(effects)).toMatchObject({ result: "shared", winnerIds: ["p2", "p3"] });
    expect(gameFinished(effects)).toMatchObject({ decidedBy: "shared", winnerIds: ["p2", "p3"] });
    expect(state.decidedBy).toBe("shared");
  });

  it("shares the win among everyone when nobody scores in the shootout", () => {
    const { effects } = playShootout([null, null, null, null, null]);
    expect(shootoutFinished(effects)).toMatchObject({ result: "shared", winnerIds: ["p2", "p3"] });
  });

  it("applies the limit rule sooner when fewer than 5 questions were reserved", () => {
    const { effects } = playShootout(["p3", null], { reserve: 2 });
    expect(shootoutFinished(effects)).toMatchObject({
      result: "won",
      winnerIds: ["p3"],
      questionsPlayed: 2,
    });
  });

  it("never tells the room anyone's shootout points before the shootout is over", () => {
    const { effects } = playShootout(["p2", "p3", "p2"]);
    const beforeResult = effects.slice(0, -2);
    for (const effect of beforeResult) {
      if (effect.type === "broadcast")
        expect(JSON.stringify(effect.payload)).not.toMatch(/[Pp]oints/);
    }
  });

  it("keeps the host's early end as the reason when a shootout follows it", () => {
    let { state } = expectOk(
      startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
    );
    // Everyone is level on 0, so ending now starts a shootout among all three.
    state = expectOk(endGame(state, { playerId: "p1" }, makeContext({ now: START + 1_000 }))).state;
    state = expectOk(shootoutIntroOver(state, makeContext({ now: state.nextQuestionAt! }))).state;

    let effects: Effect[] = [];
    for (let i = 0; i < 2; i++) {
      const live = state.questions[state.currentQuestionIndex]!;
      state = expectOk(
        submitAnswer(
          state,
          { playerId: "p3", questionId: live.id, optionId: live.snapshot.correctOptionId },
          makeContext({ now: live.startedAt! + 1_000 }),
        ),
      ).state;
      ({ state, effects } = expectOk(
        revealOver(state, makeContext({ now: state.nextQuestionAt! })),
      ));
    }
    expect(gameFinished(effects)).toMatchObject({ endReason: "hostEnded", decidedBy: "shootout" });
  });
});

describe("shootout: edge cases", () => {
  const ctxAt = (now: number) => makeContext({ now });
  const events = (effects: Effect[]) => effects.map((e) => ("event" in e ? e.event : e.type));
  function payloadOf<E extends "shootout:finished" | "game:finished">(effects: Effect[], event: E) {
    for (const e of effects) if (e.type === "broadcast" && e.event === event) return e.payload;
    return undefined;
  }

  // A shootout among `contenders` (out of 4 players), with its first question live. Each contender
  // won one main question, so they are level on 1; p4 (or whoever isn't a contender) has 0.
  function inShootout(contenders = ["p2", "p3"]) {
    let { state } = expectOk(
      startGame(
        makeLobby(4, { questionCount: contenders.length }),
        { playerId: "p1", questions: makeQuestions(contenders.length + 5) },
        makeContext(),
      ),
    );
    for (const winner of contenders) {
      const live = state.questions[state.currentQuestionIndex]!;
      state = expectOk(
        submitAnswer(
          state,
          { playerId: winner, questionId: live.id, optionId: live.snapshot.correctOptionId },
          ctxAt(live.startedAt! + 1_000),
        ),
      ).state;
      state = expectOk(revealOver(state, ctxAt(state.nextQuestionAt!))).state;
    }
    return expectOk(shootoutIntroOver(state, ctxAt(state.nextQuestionAt!))).state;
  }

  // Plays the live shootout question: `winner` answers correctly, then its reveal ends.
  function win(state: RoomState, winner: string) {
    const live = state.questions[state.currentQuestionIndex]!;
    const closed = expectOk(
      submitAnswer(
        state,
        { playerId: winner, questionId: live.id, optionId: live.snapshot.correctOptionId },
        ctxAt(live.startedAt! + 1_000),
      ),
    ).state;
    return expectOk(revealOver(closed, ctxAt(closed.nextQuestionAt!))).state;
  }

  describe("the host ends the game during the shootout", () => {
    it("closes the live question and goes straight to the results: the most points wins", () => {
      const state = win(inShootout(), "p3");
      const live = state.questions[state.currentQuestionIndex]!;
      const result = expectOk(endGame(state, { playerId: "p1" }, ctxAt(live.startedAt! + 2_000)));

      expect(result.state).toMatchObject({ status: "finished", decidedBy: "shootout" });
      expect(live.id).toBe(result.state.questions[state.currentQuestionIndex]!.id);
      expect(result.state.questions[state.currentQuestionIndex]!.endReason).toBe("gameEnded");
      expect(events(result.effects)).toEqual(["clearTimer", "shootout:finished", "game:finished"]);
      expect(payloadOf(result.effects, "shootout:finished")).toMatchObject({
        result: "won",
        winnerIds: ["p3"],
        points: { p2: 0, p3: 1 },
        questionsPlayed: 2,
      });
      expect(payloadOf(result.effects, "game:finished")).toMatchObject({ endReason: "hostEnded" });
    });

    it("shares the win when the contenders are level", () => {
      const result = expectOk(endGame(inShootout(), { playerId: "p1" }, makeContext()));
      expect(payloadOf(result.effects, "shootout:finished")).toMatchObject({
        result: "shared",
        winnerIds: ["p2", "p3"],
      });
      expect(result.state.decidedBy).toBe("shared");
    });

    it("works during the intro too, before any shootout question", () => {
      let { state } = expectOk(
        startGame(makeLobby(3), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
      );
      // Everyone level on 0: ending starts the shootout intro; ending again stops it.
      state = expectOk(endGame(state, { playerId: "p1" }, makeContext())).state;
      expect(state.stage).toBe("shootoutIntro");

      const result = expectOk(endGame(state, { playerId: "p1" }, makeContext()));
      expect(result.state.status).toBe("finished");
      expect(payloadOf(result.effects, "shootout:finished")).toMatchObject({
        result: "shared",
        questionsPlayed: 0,
      });
    });
  });

  describe("a contender leaves", () => {
    it("is out of the shootout, and the last contender left wins straight away", () => {
      const state = win(inShootout(), "p2");
      const result = expectOk(leave(state, { playerId: "p2" }, ctxAt(START + 100_000)));

      expect(result.state.players[1]).toMatchObject({ status: "left", shootoutStatus: "out" });
      expect(result.state.status).toBe("finished");
      expect(events(result.effects)).toEqual([
        "room:playerLeft",
        "clearTimer",
        "shootout:finished",
        "game:finished",
      ]);
      // p3 wins even though the leaver had more shootout points; the leaver is still listed.
      expect(payloadOf(result.effects, "shootout:finished")).toMatchObject({
        result: "won",
        winnerIds: ["p3"],
        points: { p2: 1, p3: 0 },
      });
      expect(payloadOf(result.effects, "game:finished")).toMatchObject({
        endReason: "completed",
        decidedBy: "shootout",
        shootout: { contenderIds: ["p2", "p3"] },
      });
    });

    it("lets the others play on when more than one contender is left", () => {
      const state = inShootout(["p1", "p2", "p3"]);
      const result = expectOk(leave(state, { playerId: "p1" }, makeContext()));

      expect(result.state.status).toBe("inProgress");
      expect(
        result.state.players.filter((p) => p.shootoutStatus === "contender").map((p) => p.id),
      ).toEqual(["p2", "p3"]);
    });

    it("ignores a watcher leaving", () => {
      const result = expectOk(leave(inShootout(), { playerId: "p4" }, makeContext()));
      expect(result.state).toMatchObject({ status: "inProgress", phase: "shootout" });
    });
  });

  describe("a contender disconnects", () => {
    it("stays in, and the question doesn't wait for them", () => {
      let state = inShootout();
      state = expectOk(playerDisconnected(state, { playerId: "p2" }, makeContext())).state;
      expect(state.players[1]).toMatchObject({
        shootoutStatus: "contender",
        connection: "disconnected",
      });

      // p3, the only connected contender, answers wrong: everyone who can answer is locked out.
      const live = state.questions[state.currentQuestionIndex]!;
      const wrong = live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
      const result = expectOk(
        submitAnswer(
          state,
          { playerId: "p3", questionId: live.id, optionId: wrong },
          ctxAt(live.startedAt! + 1_000),
        ),
      );
      expect(result.state.questions[state.currentQuestionIndex]!.endReason).toBe("allLockedOut");
    });

    it("can still win after reconnecting", () => {
      let state = inShootout();
      state = expectOk(playerDisconnected(state, { playerId: "p2" }, makeContext())).state;
      state = expectOk(playerReconnected(state, { playerId: "p2" }, makeContext())).state;
      // The first question timed out while p2 was away; then p2 takes the next two.
      const live = state.questions[state.currentQuestionIndex]!;
      state = expectOk(
        questionDeadlinePassed(
          state,
          { questionId: live.id },
          ctxAt(live.endsAt! + ANSWER_GRACE_MS),
        ),
      ).state;
      state = expectOk(revealOver(state, ctxAt(state.nextQuestionAt!))).state;
      state = win(win(state, "p2"), "p2");
      expect(state).toMatchObject({ status: "finished", decidedBy: "shootout" });
      expect(state.players[1]!.shootoutStatus).toBe("winner");
    });
  });

  describe("an abandoned game (everyone disconnected for 10 minutes)", () => {
    const abandonAll = (state: RoomState) => {
      for (const id of ["p1", "p2", "p3", "p4"]) {
        state = expectOk(playerDisconnected(state, { playerId: id }, makeContext())).state;
      }
      return expectOk(abandonDue(state, makeContext()));
    };

    it("shares the win when players are level at the top, with no shootout", () => {
      const { state: started } = expectOk(
        startGame(makeLobby(4), { playerId: "p1", questions: makeQuestions(12) }, makeContext()),
      );
      started.players[1]!.score = 2;
      started.players[2]!.score = 2;
      const result = abandonAll(started);

      expect(result.state).toMatchObject({
        status: "finished",
        endReason: "abandoned",
        decidedBy: "shared",
      });
      expect(events(result.effects)).toEqual(["clearTimer", "game:finished"]);
      expect(payloadOf(result.effects, "game:finished")).toMatchObject({
        decidedBy: "shared",
        winnerIds: ["p2", "p3"],
        shootout: null,
      });
    });

    it("decides a shootout by the limit rule", () => {
      const result = abandonAll(win(inShootout(), "p3"));

      expect(events(result.effects)).toEqual(["clearTimer", "shootout:finished", "game:finished"]);
      expect(payloadOf(result.effects, "shootout:finished")).toMatchObject({
        result: "won",
        winnerIds: ["p3"],
      });
      expect(payloadOf(result.effects, "game:finished")).toMatchObject({ endReason: "abandoned" });
    });
  });
});

describe("serverRestarted (restart recovery, G10)", () => {
  const BOOT = START + 5_000;
  const ctxAt = (now: number) => makeContext({ now });
  const restart = (state: RoomState, now = BOOT) => expectOk(serverRestarted(state, ctxAt(now)));

  // A started game with its first question live, started at START.
  const startedGame = (players = 3) =>
    expectOk(
      startGame(
        makeLobby(players),
        { playerId: "p1", questions: makeQuestions(15) },
        makeContext(),
      ),
    ).state;

  // A 2-player game whose only main question timed out, so both tie on 0: the shootout intro.
  function shootoutIntro() {
    const game = expectOk(
      startGame(
        makeLobby(2, { questionCount: 1 }),
        { playerId: "p1", questions: makeQuestions(6) },
        makeContext(),
      ),
    ).state;
    const live = game.questions[0]!;
    const closed = expectOk(
      questionDeadlinePassed(game, { questionId: live.id }, ctxAt(live.endsAt! + ANSWER_GRACE_MS)),
    ).state;
    return expectOk(revealOver(closed, ctxAt(closed.nextQuestionAt!))).state;
  }

  describe("a game idle for more than 10 minutes", () => {
    it("finishes as serverRestart, and players level at the top share the win", () => {
      const game = startedGame();
      const result = restart(game, game.lastActivityAt + RESTART_IDLE_MS + 1);

      expect(result.state).toMatchObject({
        status: "finished",
        stage: "results",
        endReason: "serverRestart",
        decidedBy: "shared",
      });
      // The live question closes as gameEnded, with no reveal.
      expect(result.state.questions[0]).toMatchObject({
        status: "unanswered",
        endReason: "gameEnded",
      });
      expect(result.effects).toContainEqual({ type: "clearTimer", slot: "progress" });
      const finished = result.effects.find(
        (e) => e.type === "broadcast" && e.event === "game:finished",
      );
      expect(finished).toMatchObject({ payload: { winnerIds: ["p1", "p2", "p3"] } });
    });

    it("finishes a shootout by the limit rule", () => {
      const intro = shootoutIntro();
      const result = restart(intro, intro.lastActivityAt + RESTART_IDLE_MS + 1);

      expect(result.state).toMatchObject({
        status: "finished",
        endReason: "serverRestart",
        decidedBy: "shared",
      });
      expect(result.state.players.map((p) => p.shootoutStatus)).toEqual(["winner", "winner"]);
    });

    it("is resumed at exactly 10 minutes", () => {
      const game = startedGame();
      const result = restart(game, game.lastActivityAt + RESTART_IDLE_MS);
      expect(result.state.status).toBe("inProgress");
    });
  });

  describe("a game resumed", () => {
    it("marks everyone disconnected from now; earlier drops and leavers keep theirs", () => {
      let game = startedGame(4);
      game = expectOk(playerDisconnected(game, { playerId: "p2" }, ctxAt(START + 1_000))).state;
      game = expectOk(leave(game, { playerId: "p4" }, ctxAt(START + 2_000))).state;

      const result = restart(game);

      expect(
        result.state.players.map(({ id, connection, disconnectedAt }) => ({
          id,
          connection,
          disconnectedAt,
        })),
      ).toEqual([
        { id: "p1", connection: "disconnected", disconnectedAt: BOOT },
        { id: "p2", connection: "disconnected", disconnectedAt: START + 1_000 },
        { id: "p3", connection: "disconnected", disconnectedAt: BOOT },
        { id: "p4", connection: "connected", disconnectedAt: null },
      ]);
      // Nothing else changes, and nothing is sent: nobody is connected yet.
      expect(result.state).toMatchObject({
        status: "inProgress",
        stage: "question",
        lastActivityAt: game.lastActivityAt,
        stateVersion: game.stateVersion,
      });
      expect(result.effects.every((e) => e.type === "setTimer")).toBe(true);
    });

    it("sets the question deadline, the host transfer and the abandon timers again", () => {
      const game = startedGame();
      const live = game.questions[0]!;

      expect(restart(game).effects).toEqual([
        {
          type: "setTimer",
          at: live.endsAt! + ANSWER_GRACE_MS,
          timer: { slot: "progress", kind: "questionDeadline", questionId: live.id },
        },
        {
          type: "setTimer",
          at: BOOT + HOST_TRANSFER_MS,
          timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: "p1" },
        },
        { type: "setTimer", at: BOOT + ABANDON_MS, timer: { slot: "abandon", kind: "abandon" } },
      ]);
    });

    it("keeps an earlier drop's timing: the host's 60 seconds and the abandon timer run on", () => {
      let game = startedGame(2);
      game = expectOk(playerDisconnected(game, { playerId: "p1" }, ctxAt(START + 1_000))).state;
      game = expectOk(playerDisconnected(game, { playerId: "p2" }, ctxAt(START + 2_000))).state;

      const { effects } = restart(game);
      expect(effects).toContainEqual({
        type: "setTimer",
        at: START + 1_000 + HOST_TRANSFER_MS,
        timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: "p1" },
      });
      // From when the last one dropped.
      expect(effects).toContainEqual({
        type: "setTimer",
        at: START + 2_000 + ABANDON_MS,
        timer: { slot: "abandon", kind: "abandon" },
      });
    });

    it("waits out the rest of a reveal", () => {
      const game = startedGame();
      const live = game.questions[0]!;
      const reveal = expectOk(
        submitAnswer(
          game,
          { playerId: "p2", questionId: live.id, optionId: live.snapshot.correctOptionId },
          ctxAt(START + 1_000),
        ),
      ).state;

      expect(restart(reveal).effects[0]).toEqual({
        type: "setTimer",
        at: reveal.nextQuestionAt,
        timer: { slot: "progress", kind: "revealOver" },
      });
    });

    it("waits out the rest of a shootout intro", () => {
      const intro = shootoutIntro();
      const result = restart(intro, intro.lastActivityAt + 1_000);

      expect(result.state.stage).toBe("shootoutIntro");
      expect(result.effects[0]).toEqual({
        type: "setTimer",
        at: intro.nextQuestionAt,
        timer: { slot: "progress", kind: "shootoutIntroOver" },
      });
    });
  });

  it("changes nothing in a lobby or a finished game", () => {
    const lobby = makeLobby(3);
    expect(restart(lobby)).toEqual({ ok: true, state: lobby, effects: [] });

    const game = startedGame();
    const finished = expectOk(endGame(game, { playerId: "p1" }, ctxAt(START + 1_000)));
    // 0�0�0 after the host ends it means a shootout; end that too.
    const done = expectOk(endGame(finished.state, { playerId: "p1" }, ctxAt(START + 2_000))).state;
    expect(done.status).toBe("finished");
    expect(restart(done)).toEqual({ ok: true, state: done, effects: [] });
  });
});

describe("lobbyExpired (cleanup sweep, G11)", () => {
  const ctxAt = (now: number) => makeContext({ now });

  it("closes a lobby with no activity for 2 hours; it stays on the lobby stage", () => {
    const lobby = makeLobby(2);
    const result = expectOk(lobbyExpired(lobby, ctxAt(lobby.lastActivityAt + LOBBY_IDLE_MS)));

    expect(result.state).toMatchObject({
      status: "closed",
      stage: "lobby",
      endedAt: lobby.lastActivityAt + LOBBY_IDLE_MS,
    });
    expect(result.effects).toEqual([]);
  });

  it("leaves a lobby open if something happened in the last 2 hours", () => {
    const lobby = makeLobby(2);
    // Someone joined after the sweep picked the lobby out.
    const later = { ...lobby, lastActivityAt: lobby.lastActivityAt + 60_000 };
    const result = lobbyExpired(later, ctxAt(lobby.lastActivityAt + LOBBY_IDLE_MS));
    expect(result).toEqual({ ok: true, state: later, effects: [] });
  });

  it("changes nothing in a game that has started", () => {
    const game = expectOk(
      startGame(makeLobby(2), { playerId: "p1", questions: makeQuestions(15) }, makeContext()),
    ).state;
    const result = lobbyExpired(game, ctxAt(START + LOBBY_IDLE_MS * 10));
    expect(result).toEqual({ ok: true, state: game, effects: [] });
  });
});

describe("buildRoomView (room:state, G19, §24.1)", () => {
  const ctxAt = (now: number) => makeContext({ now });
  const NOW = START + 2_000;

  const startedGame = (lobby = makeLobby(3, { questionCount: 2 })) =>
    expectOk(startGame(lobby, { playerId: "p1", questions: makeQuestions(7) }, makeContext()));
  const liveOf = (state: RoomState) => state.questions[state.currentQuestionIndex]!;
  const answer = (state: RoomState, playerId: string, correct: boolean, now = START + 1_000) => {
    const live = liveOf(state);
    const optionId = correct
      ? live.snapshot.correctOptionId
      : live.snapshot.options.find((o) => o.id !== live.snapshot.correctOptionId)!.id;
    return expectOk(submitAnswer(state, { playerId, questionId: live.id, optionId }, ctxAt(now)));
  };
  // The payload of the broadcast for `event`, without its stateVersion.
  function payloadOf(effects: Effect[], event: string): Record<string, unknown> {
    const effect = effects.find((e) => e.type === "broadcast" && e.event === event);
    if (!effect || effect.type !== "broadcast") throw new Error(`no ${event}`);
    return without(effect.payload, "stateVersion");
  }
  // A copy of `object` without `key`.
  const without = (object: object, key: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));
  const view = (state: RoomState, playerId = "p2") => buildRoomView(state, playerId, NOW)!;

  it("shows a lobby: players without scores, my own details, nothing else", () => {
    const lobby = makeLobby(2);
    const player = (n: number) => ({
      id: `p${n}`,
      displayName: `Player ${n}`,
      isHost: n === 1,
      role: "player",
      status: "active",
      connection: "connected",
      wins: 0,
    });

    expect(view(lobby, "p1")).toEqual({
      roomCode: "K7QX2M",
      status: "waiting",
      stage: "lobby",
      phase: "main",
      settings: lobby.settings,
      gameNumber: 1,
      hostPlayerId: "p1",
      players: [player(1), player(2)],
      me: {
        playerId: "p1",
        role: "player",
        score: 0,
        shootoutStatus: "none",
        shootoutPoints: 0,
        attempt: "none",
      },
      question: null,
      lastClosed: null,
      shootout: null,
      results: null,
      nextQuestionAt: null,
      serverNow: NOW,
      stateVersion: lobby.stateVersion,
    });
  });

  it("is null for someone who is not in the room", () => {
    expect(buildRoomView(makeLobby(2), "stranger", NOW)).toBeNull();
  });

  it("shows the live question exactly as question:new did, without the answer", () => {
    const started = startedGame();
    const expected = without(payloadOf(started.effects, "question:new"), "serverNow");

    const shown = view(started.state);

    expect(shown.question).toEqual(expected);
    expect(shown.stateVersion).toBe(started.state.stateVersion);
    expect(JSON.stringify(shown)).not.toContain("correctOptionId");
    expect(shown.me.attempt).toBe("none");
  });

  it("shows my own lock-out while the question is live", () => {
    const wrong = answer(startedGame().state, "p2", false).state;
    expect(view(wrong, "p2").me.attempt).toBe("wrong");
    expect(view(wrong, "p3").me.attempt).toBe("none");
  });

  it("shows the reveal exactly as question:closed did, and only my own score", () => {
    const afterWrong = answer(startedGame().state, "p3", false).state;
    const closed = answer(afterWrong, "p2", true, START + 1_500);

    const winner = view(closed.state, "p2");
    const loser = view(closed.state, "p3");

    expect(winner.lastClosed).toEqual(payloadOf(closed.effects, "question:closed"));
    expect(winner).toMatchObject({ stage: "reveal", question: null });
    expect(winner.nextQuestionAt).toBe(closed.state.nextQuestionAt);
    expect(winner.me).toMatchObject({ score: 1, attempt: "correct" });
    expect(loser.me).toMatchObject({ score: 0, attempt: "wrong" });
    // Nobody's view says who won or what anyone else scored.
    expect(Object.keys(loser.players[0]!)).not.toContain("score");
    expect(loser.lastClosed).toEqual(winner.lastClosed);
  });

  it("shows the shootout's contenders and rules from the intro on", () => {
    // 1 main question nobody answers: all three tie on 0.
    const started = startedGame(makeLobby(3, { questionCount: 1 }));
    const live = liveOf(started.state);
    const timedOut = expectOk(
      questionDeadlinePassed(
        started.state,
        { questionId: live.id },
        ctxAt(live.endsAt! + ANSWER_GRACE_MS),
      ),
    ).state;
    const intro = expectOk(revealOver(timedOut, ctxAt(timedOut.nextQuestionAt!)));
    const announced = payloadOf(intro.effects, "shootout:started");

    const shown = view(intro.state);

    expect(shown).toMatchObject({ stage: "shootoutIntro", phase: "shootout" });
    expect(shown.shootout).toEqual({
      contenderIds: announced.contenderIds,
      winsNeeded: announced.winsNeeded,
      maxQuestions: announced.maxQuestions,
    });
    expect(shown.nextQuestionAt).toBe(announced.firstQuestionAt);
  });

  describe("shows the results exactly as game:finished did", () => {
    it("after a single top scorer wins", () => {
      const { state } = startedGame(makeLobby(3, { questionCount: 1 }));
      const closed = answer(state, "p2", true);
      const finished = expectOk(revealOver(closed.state, ctxAt(closed.state.nextQuestionAt!)));

      expect(finished.state.decidedBy).toBe("score");
      expect(view(finished.state).results).toEqual(payloadOf(finished.effects, "game:finished"));
    });

    it("after an abandoned game with a shared win and a leaver", () => {
      let state = startedGame(makeLobby(4, { questionCount: 2 })).state;
      state = expectOk(leave(state, { playerId: "p4" }, ctxAt(START + 500))).state;
      for (const id of ["p1", "p2", "p3"]) {
        state = expectOk(playerDisconnected(state, { playerId: id }, ctxAt(START + 1_000))).state;
      }
      const finished = expectOk(abandonDue(state, ctxAt(START + 1_000 + ABANDON_MS)));

      expect(finished.state.decidedBy).toBe("shared");
      expect(view(finished.state).results).toEqual(payloadOf(finished.effects, "game:finished"));
    });

    it("after a shootout someone wins", () => {
      const started = startedGame(makeLobby(2, { questionCount: 1 }));
      // Nobody has scored, so the host ending the game starts a 0–0 shootout.
      let state = expectOk(endGame(started.state, { playerId: "p1" }, ctxAt(START + 500))).state;
      state = expectOk(shootoutIntroOver(state, ctxAt(state.nextQuestionAt!))).state;
      let last = answer(state, "p2", true, state.lastActivityAt + 1_000);
      last = expectOk(revealOver(last.state, ctxAt(last.state.nextQuestionAt!)));
      last = answer(last.state, "p2", true, last.state.lastActivityAt + 1_000);
      last = expectOk(revealOver(last.state, ctxAt(last.state.nextQuestionAt!)));

      expect(last.state.decidedBy).toBe("shootout");
      expect(view(last.state).results).toEqual(payloadOf(last.effects, "game:finished"));
    });

    it("after the host ends a shootout and the limit rule shares the win", () => {
      const started = startedGame(makeLobby(3, { questionCount: 1 }));
      let state = expectOk(endGame(started.state, { playerId: "p1" }, ctxAt(START + 500))).state;
      state = expectOk(shootoutIntroOver(state, ctxAt(state.nextQuestionAt!))).state;
      const finished = expectOk(
        endGame(state, { playerId: "p1" }, ctxAt(state.lastActivityAt + 1)),
      );

      expect(finished.state.decidedBy).toBe("shared");
      expect(view(finished.state).results).toEqual(payloadOf(finished.effects, "game:finished"));
    });
  });
});

describe("rematch", () => {
  const LATER = START + 60_000;

  // A finished 3-question game that p2 won 1–0: the host ended it after question 1. `leaver` leaves
  // during the game.
  function finishedGame(lobby = makeLobby(3, { questionCount: 3 }), leaver?: string) {
    let { state } = expectOk(
      startGame(lobby, { playerId: "p1", questions: makeQuestions(5) }, makeContext()),
    );
    if (leaver) state = expectOk(leave(state, { playerId: leaver }, makeContext())).state;
    const first = state.questions[0]!;
    const { state: answered } = expectOk(
      submitAnswer(
        state,
        { playerId: "p2", questionId: first.id, optionId: first.snapshot.correctOptionId },
        makeContext({ now: START + 1_000 }),
      ),
    );
    return expectOk(endGame(answered, { playerId: "p1" }, makeContext({ now: START + 2_000 })))
      .state;
  }

  const again = (state: RoomState, settings = state.settings, playerId = "p1") =>
    rematch(state, { playerId, settings }, makeContext({ now: LATER }));

  it("gives each winner a win when a game finishes", () => {
    expect(finishedGame().players.map((p) => p.wins)).toEqual([0, 1, 0]);
  });

  it("takes everyone back to the lobby with the new settings, scores cleared and wins kept", () => {
    const finished = finishedGame();
    const settings = { ...finished.settings, questionCount: 15 };
    const result = expectOk(again(finished, settings));

    expect(result.state).toMatchObject({
      status: "waiting",
      stage: "lobby",
      phase: "main",
      settings,
      hostPlayerId: "p1",
      questions: [],
      currentQuestionIndex: -1,
      nextQuestionAt: null,
      endReason: null,
      decidedBy: null,
      startedAt: null,
      endedAt: null,
      lastActivityAt: LATER,
      gameNumber: 2,
      stateVersion: finished.stateVersion + 1,
    });
    expect(
      result.state.players.map(({ id, score, wins, shootoutStatus, shootoutPoints }) => ({
        id,
        score,
        wins,
        shootoutStatus,
        shootoutPoints,
      })),
    ).toEqual([
      { id: "p1", score: 0, wins: 0, shootoutStatus: "none", shootoutPoints: 0 },
      { id: "p2", score: 0, wins: 1, shootoutStatus: "none", shootoutPoints: 0 },
      { id: "p3", score: 0, wins: 0, shootoutStatus: "none", shootoutPoints: 0 },
    ]);
    // Everyone is sent their own full room state.
    expect(result.effects).toEqual([{ type: "pushRoomState" }]);
  });

  it("removes players who left during the game", () => {
    const finished = finishedGame(makeLobby(3, { questionCount: 3 }), "p3");
    const { state } = expectOk(again(finished));
    expect(state.players.map((p) => p.id)).toEqual(["p1", "p2"]);
  });

  it("lets new players join the lobby again, with no wins", () => {
    const { state } = expectOk(again(finishedGame()));
    const joined = expectOk(
      playerJoined(
        state,
        { player: { id: "p4", displayName: "Player 4", joinOrder: 4 } },
        makeContext({ now: LATER }),
      ),
    );
    expect(joined.state.players.at(-1)).toMatchObject({ id: "p4", wins: 0 });
  });

  it("adds up wins over several games in the room", () => {
    const { state: lobby } = expectOk(again(finishedGame()));
    expect(finishedGame(lobby).players.map((p) => p.wins)).toEqual([0, 2, 0]);
  });

  it("shows the wins and the game number in the room state, with no results", () => {
    const { state } = expectOk(again(finishedGame()));
    const view = buildRoomView(state, "p3", LATER)!;
    expect(view).toMatchObject({ stage: "lobby", gameNumber: 2, results: null });
    expect(view.players.map((p) => p.wins)).toEqual([0, 1, 0]);
  });

  it("is refused until the game has finished", () => {
    const lobby = makeLobby(3, { questionCount: 3 });
    expect(again(lobby)).toEqual({ ok: false, code: "gameNotFinished" });
    const { state: started } = expectOk(
      startGame(lobby, { playerId: "p1", questions: makeQuestions(5) }, makeContext()),
    );
    expect(again(started)).toEqual({ ok: false, code: "gameNotFinished" });
  });

  it("is for the host only", () => {
    const finished = finishedGame();
    expect(again(finished, finished.settings, "p2")).toEqual({ ok: false, code: "notHost" });
  });

  it("refuses fewer seats than there are players still in the room", () => {
    const finished = finishedGame();
    const result = again(finished, { ...finished.settings, maxPlayers: 2 });
    expect(result).toMatchObject({ ok: false, code: "validationError" });
  });
});
