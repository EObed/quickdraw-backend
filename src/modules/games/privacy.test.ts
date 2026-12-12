// Automated privacy checks (guide Phase 7, §24.1, G7). Plays many random games through the engine and,
// after every step, checks every message and every player's room state:
// - every broadcast has exactly its allowed keys (no winner, no scores, no correct answer);
// - private messages only carry the receiving player's own result and numbers;
// - no room state shows another player's score, a live question's answer, or a winner before the end.
// Each game comes from a seed, so a failure names the seed and can be replayed exactly.

import { describe, expect, it } from "vitest";
import { playerEventSchemas, roomEventSchemas } from "../../test/event-schemas.js";
import {
  ANSWER_GRACE_MS,
  buildRoomView,
  endGame,
  leave,
  playerDisconnected,
  playerReconnected,
  questionDeadlinePassed,
  revealOver,
  shootoutIntroOver,
  startGame,
  submitAnswer,
} from "./game.engine.js";
import { makeLobby, makeQuestions, seededRandom, START } from "./engine-test-helpers.js";
import type { EngineContext, EngineResult, RoomState } from "./game.types.js";

const GAMES = 300;
const MAX_STEPS = 400;

type Stats = { shootouts: number; finished: number; hostEnded: number; leaves: number };

// Checks one accepted step: the messages it produced and what each player may now see.
function checkStep(
  seed: number,
  after: RoomState,
  result: Extract<EngineResult, { ok: true }>,
  now: number,
) {
  const where = `seed ${seed}`;
  for (const effect of result.effects) {
    if (effect.type === "broadcast") {
      const parsed = roomEventSchemas[effect.event].safeParse(effect.payload);
      expect(parsed.success, `${where}: ${effect.event} ${JSON.stringify(effect.payload)}`).toBe(
        true,
      );
    } else if (effect.type === "send") {
      const parsed = playerEventSchemas[effect.event].safeParse(effect.payload);
      expect(parsed.success, `${where}: ${effect.event}`).toBe(true);
      const player = after.players.find((p) => p.id === effect.playerId)!;
      if (effect.event === "score:update") {
        // Their own numbers, never anyone else's.
        expect(effect.payload, where).toEqual({
          score: player.score,
          shootoutPoints: player.shootoutPoints,
        });
      } else if (effect.payload.correct) {
        // Only the real winner of that question is told they were right.
        const question = after.questions.find((q) => q.id === effect.payload.questionId)!;
        expect(question.winnerPlayerId, where).toBe(effect.playerId);
      }
    }
  }

  const live = after.questions[after.currentQuestionIndex];
  const answerHidden = after.stage === "question" && live?.status === "active";
  for (const player of after.players) {
    const view = buildRoomView(after, player.id, now)!;
    const text = JSON.stringify(view);
    // Nobody else's score; their own is right.
    for (const shown of view.players) expect(Object.keys(shown), where).not.toContain("score");
    expect(view.me.score, where).toBe(player.score);
    if (after.status !== "finished") {
      expect(view.results, where).toBeNull();
      expect(text, where).not.toMatch(/winner/i);
    }
    if (answerHidden) expect(text, where).not.toContain("correctOptionId");
  }
}

// One random game from `seed`. Returns what happened, for the coverage checks below.
function playRandomGame(seed: number, stats: Stats) {
  const random = seededRandom(seed);
  const chance = (p: number) => random() < p;
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;
  let now = START;
  let ids = 0;
  const ctx = (): EngineContext => ({
    now,
    random,
    newId: () => `gq-${seed}-${++ids}`,
    allowSoloStart: false,
  });

  // 2–5 answering players; sometimes a spectating host as well.
  const spectatorHost = chance(0.2);
  const playerCount = 2 + Math.floor(random() * 4) + (spectatorHost ? 1 : 0);
  let state = makeLobby(
    playerCount,
    { questionCount: 1 + Math.floor(random() * 3), revealDurationSec: 3 },
    spectatorHost ? "spectator" : "player",
  );

  const apply = (result: EngineResult) => {
    if (!result.ok || result.state === state) return;
    checkStep(seed, result.state, result, now);
    if (result.effects.some((e) => e.type === "broadcast" && e.event === "shootout:started")) {
      stats.shootouts++;
    }
    state = result.state;
  };

  // A function call, because TypeScript can't see apply() changing `state` and would narrow it.
  const current = (): RoomState => state;

  apply(startGame(state, { playerId: "p1", questions: makeQuestions(10) }, ctx()));

  for (let step = 0; step < MAX_STEPS && state.status === "inProgress"; step++) {
    const live = state.questions[state.currentQuestionIndex]!;
    const someone = pick(state.players).id;

    if (state.stage === "reveal" || state.stage === "shootoutIntro") {
      // Now and then something happens during the pause; otherwise it ends.
      if (chance(0.2)) {
        apply(playerDisconnected(state, { playerId: someone }, ctx()));
      } else {
        now = state.nextQuestionAt!;
        apply(
          state.stage === "reveal" ? revealOver(state, ctx()) : shootoutIntroOver(state, ctx()),
        );
      }
      continue;
    }

    const roll = random();
    if (roll < 0.65) {
      // An answer some time during the question, right about a third of the time.
      now = Math.max(
        now,
        live.startedAt! + Math.floor(random() * (live.endsAt! - live.startedAt!)),
      );
      const right = live.snapshot.correctOptionId;
      const optionId = chance(0.35)
        ? right
        : pick(live.snapshot.options.filter((o) => o.id !== right)).id;
      apply(submitAnswer(state, { playerId: someone, questionId: live.id, optionId }, ctx()));
    } else if (roll < 0.75) {
      now = Math.max(now, live.endsAt! + ANSWER_GRACE_MS);
      apply(questionDeadlinePassed(state, { questionId: live.id }, ctx()));
    } else if (roll < 0.84) {
      apply(playerDisconnected(state, { playerId: someone }, ctx()));
    } else if (roll < 0.94) {
      apply(playerReconnected(state, { playerId: someone }, ctx()));
    } else if (roll < 0.97) {
      const before = state.players.filter((p) => p.status === "left").length;
      apply(leave(state, { playerId: someone }, ctx()));
      if (state.players.filter((p) => p.status === "left").length > before) stats.leaves++;
    } else {
      apply(endGame(state, { playerId: state.hostPlayerId ?? "p1" }, ctx()));
      if (current().status === "finished" && current().endReason === "hostEnded") stats.hostEnded++;
    }
  }

  if (state.status === "finished") stats.finished++;
}

describe("privacy across random games (§24.1, G7)", () => {
  it(`keeps winners, scores and answers private in ${GAMES} random games`, () => {
    const stats: Stats = { shootouts: 0, finished: 0, hostEnded: 0, leaves: 0 };
    for (let seed = 1; seed <= GAMES; seed++) playRandomGame(seed, stats);

    // The random games really went everywhere worth checking.
    // (With these seeds: all 300 finish, 139 shootouts, 55 ended by the host, 90 leaves.)
    expect(stats.finished).toBe(GAMES);
    expect(stats.shootouts).toBeGreaterThan(100);
    expect(stats.hostEnded).toBeGreaterThan(40);
    expect(stats.leaves).toBeGreaterThan(60);
  });
});
