// The game engine: pure functions that apply the game rules (guide §7, §23, §24).
// Each one takes a RoomState, never changes it, and returns a new state plus effects (game.types.ts).

import { SHOOTOUT_RESERVE } from "../../shared/game.js";
import type { RoomStateData } from "../../shared/events.js";
import type {
  EngineContext,
  EngineResult,
  Effect,
  GameQuestionState,
  GameSettings,
  OptionId,
  PlayerRole,
  PlayerState,
  QuestionEndReason,
  QuestionSnapshot,
  RoomEndReason,
  RoomEvents,
  RoomState,
  SourceQuestion,
} from "./game.types.js";

// ─── Rules ───────────────────────────────────────────────────────────

// Answers received up to this long after endsAt still count, for network jitter (G9).
export const ANSWER_GRACE_MS = 300;
// A shootout uses at most this many questions (§24.2).
export const SHOOTOUT_MAX_QUESTIONS = 5;
// The first contender to this many shootout points wins (§24.2).
export const SHOOTOUT_WINS_NEEDED = 2;
// How long the "It's a tie!" intro shows before the first shootout question (§24.2).
export const SHOOTOUT_INTRO_MS = 3_000;
// Players needed to start, unless solo starts are allowed in development (G2).
export const MIN_PLAYERS = 2;

const OPTION_IDS: OptionId[] = ["a", "b", "c", "d"];

// ─── Helpers ─────────────────────────────────────────────────────────

// Bumps stateVersion and returns the new value, for the next message to players (G19).
function nextVersion(state: RoomState): number {
  state.stateVersion += 1;
  return state.stateVersion;
}

function broadcast<E extends keyof RoomEvents>(event: E, payload: RoomEvents[E]): Effect {
  return { type: "broadcast", event, payload } as Effect;
}

// Players taking part in the main game: still in the room and not a spectating host.
function answeringPlayers(state: RoomState) {
  return state.players.filter((player) => player.status === "active" && player.role === "player");
}

// Who may answer a question: the answering players in the main game, the contenders in a shootout.
function eligiblePlayers(state: RoomState, question: GameQuestionState) {
  return question.phase === "main"
    ? answeringPlayers(state)
    : state.players.filter((player) => player.shootoutStatus === "contender");
}

// True when every connected player who may answer has tried and been wrong (G4). Disconnected
// players don't hold a question open, but with nobody connected the deadline decides instead.
function everyoneLockedOut(state: RoomState, question: GameQuestionState): boolean {
  const connected = eligiblePlayers(state, question).filter((p) => p.connection === "connected");
  return (
    connected.length > 0 && connected.every((player) => question.attempts[player.id] !== undefined)
  );
}

// Fisher–Yates shuffle: every order is equally likely. Returns a new array.
function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

// ─── Lobby ───────────────────────────────────────────────────────────

// The in-memory state for a room that has just been created, still in its lobby.
export function createLobbyState(room: {
  id: string;
  code: string;
  settings: GameSettings;
  host: { id: string; displayName: string; role: PlayerRole };
  now: number;
}): RoomState {
  return {
    id: room.id,
    code: room.code,
    status: "waiting",
    stage: "lobby",
    phase: "main",
    settings: room.settings,
    hostPlayerId: room.host.id,
    players: [
      {
        id: room.host.id,
        displayName: room.host.displayName,
        joinOrder: 1,
        isHost: true,
        role: room.host.role,
        score: 0,
        status: "active",
        connection: "connected",
        disconnectedAt: null,
        shootoutStatus: "none",
        shootoutPoints: 0,
        wins: 0,
      },
    ],
    questions: [],
    currentQuestionIndex: -1,
    nextQuestionAt: null,
    endReason: null,
    decidedBy: null,
    stateVersion: 0,
    gameNumber: 1,
    lastActivityAt: room.now,
    startedAt: null,
    endedAt: null,
  };
}

// A player joined the lobby. The REST join route has already checked the lobby rules (G2) and saved
// them; this adds them to the live state and tells everyone. Players who join are never spectators.
export function playerJoined(
  current: RoomState,
  action: { player: { id: string; displayName: string; joinOrder: number } },
  ctx: EngineContext,
): EngineResult {
  const { player } = action;
  if (current.status !== "waiting" || current.players.some((p) => p.id === player.id)) {
    return { ok: true, state: current, effects: [] };
  }

  const state = structuredClone(current);
  state.players.push({
    ...player,
    isHost: false,
    role: "player",
    score: 0,
    status: "active",
    connection: "connected",
    disconnectedAt: null,
    shootoutStatus: "none",
    shootoutPoints: 0,
    wins: 0,
  });
  state.lastActivityAt = ctx.now;

  const effects: Effect[] = [
    broadcast("room:playerJoined", {
      playerId: player.id,
      displayName: player.displayName,
      stateVersion: nextVersion(state),
    }),
  ];
  // Someone is here again, so an empty lobby is no longer abandoned (G3).
  if (nobodyConnected(current)) effects.push({ type: "clearTimer", slot: "abandon" });
  return { ok: true, state, effects };
}

// ─── Snapshots (G7) ──────────────────────────────────────────────────

// Copies a bank question for this game: options shuffled, then named a–d in their new order, so
// neither the order nor the ids give the answer away. The correct id stays on the server.
export function buildSnapshot(question: SourceQuestion, random: () => number): QuestionSnapshot {
  const correctCount = question.options.filter((option) => option.isCorrect).length;
  if (question.options.length !== OPTION_IDS.length || correctCount !== 1) {
    throw new Error(`Question ${question.id} needs exactly 4 options and 1 correct option`);
  }

  const shuffled = shuffle(question.options, random);
  const correctIndex = shuffled.findIndex((option) => option.isCorrect);
  return {
    text: question.text,
    difficulty: question.difficulty,
    options: shuffled.map((option, index) => ({ id: OPTION_IDS[index]!, text: option.text })),
    correctOptionId: OPTION_IDS[correctIndex]!,
    explanation: question.explanation,
  };
}

// ─── Questions ───────────────────────────────────────────────────────

// Makes question `index` the live question: sets its deadline, tells everyone (without the answer)
// and arms the deadline timer. Changes `state` in place; callers pass their own copy.
function activateQuestion(state: RoomState, index: number, ctx: EngineContext): Effect[] {
  const question = state.questions[index]!;
  const endsAt = ctx.now + state.settings.questionDurationSec * 1000;

  question.status = "active";
  question.startedAt = ctx.now;
  question.endsAt = endsAt;
  state.currentQuestionIndex = index;
  state.stage = "question";
  state.nextQuestionAt = null;
  state.lastActivityAt = ctx.now;

  return [
    broadcast("question:new", {
      ...questionPayload(state, question),
      serverNow: ctx.now,
      stateVersion: nextVersion(state),
    }),
    {
      type: "setTimer",
      at: endsAt + ANSWER_GRACE_MS,
      timer: { slot: "progress", kind: "questionDeadline", questionId: question.id },
    },
  ];
}

// What everyone may see of a live question: question:new and room:state. Never the answer (G7).
function questionPayload(
  state: RoomState,
  question: GameQuestionState,
): Omit<RoomEvents["question:new"], "serverNow" | "stateVersion"> {
  const phaseQuestions = state.questions.filter((q) => q.phase === question.phase);
  return {
    questionId: question.id,
    phase: question.phase,
    number: phaseQuestions.indexOf(question) + 1,
    // In a shootout: the reserved questions actually available (2–5).
    total: phaseQuestions.length,
    shootoutQuestion: question.shootoutQuestion,
    text: question.snapshot.text,
    // Only id and text: never correctOptionId (G7).
    options: question.snapshot.options.map(({ id, text }) => ({ id, text })),
    startedAt: question.startedAt!,
    endsAt: question.endsAt!,
    eligiblePlayerIds: eligiblePlayers(state, question).map((player) => player.id),
  };
}

// What everyone sees when a question closes: question:closed and room:state during the reveal.
// Never the winner and never scores (§24.1).
function closedPayload(
  state: RoomState,
  question: GameQuestionState,
): Omit<RoomEvents["question:closed"], "stateVersion"> {
  return {
    questionId: question.id,
    endReason: question.endReason!,
    correctOptionId: question.snapshot.correctOptionId,
    explanation: question.snapshot.explanation,
    nextQuestionAt: state.nextQuestionAt!,
  };
}

// Ends the live question and starts the reveal (§24.1): everyone sees the correct option until
// nextQuestionAt. Setting the reveal timer replaces the deadline timer in the same slot (G9).
// Changes `state` in place; callers pass their own copy.
function closeQuestion(
  state: RoomState,
  endReason: Exclude<QuestionEndReason, "gameEnded">,
  ctx: EngineContext,
): Effect[] {
  const question = state.questions[state.currentQuestionIndex]!;
  const nextQuestionAt = ctx.now + state.settings.revealDurationSec * 1000;

  question.status = endReason === "correctAnswer" ? "answered" : "unanswered";
  question.endReason = endReason;
  question.endedAt = ctx.now;
  state.stage = "reveal";
  state.nextQuestionAt = nextQuestionAt;
  state.lastActivityAt = ctx.now;

  return [
    broadcast("question:closed", {
      ...closedPayload(state, question),
      stateVersion: nextVersion(state),
    }),
    { type: "setTimer", at: nextQuestionAt, timer: { slot: "progress", kind: "revealOver" } },
  ];
}

// ─── Start (§7 step 4, G2, G5) ───────────────────────────────────────

// How many bank questions a game asks for: the main game plus the most a shootout can use.
export function questionsToPick(settings: GameSettings): number {
  return settings.questionCount + SHOOTOUT_MAX_QUESTIONS;
}

// Why this player can't start the game now, or null if they can (apart from having the questions).
// Lets the caller check before reading the question bank.
export function startRefusal(
  current: RoomState,
  playerId: string,
  ctx: EngineContext,
): Extract<EngineResult, { ok: false }> | null {
  if (current.status !== "waiting") return { ok: false, code: "gameAlreadyStarted" };

  const starter = current.players.find((player) => player.id === playerId);
  if (!starter || starter.id !== current.hostPlayerId) return { ok: false, code: "notHost" };

  const minPlayers = ctx.allowSoloStart ? 1 : MIN_PLAYERS;
  if (answeringPlayers(current).length < minPlayers) return { ok: false, code: "notEnoughPlayers" };
  return null;
}

// The host starts the game. `questions` are picked at random by the caller (questionsToPick of
// them): questionCount for the main game first, then extras reserved for a tie-break shootout (at
// least 2, at most 5 are kept).
export function startGame(
  current: RoomState,
  action: { playerId: string; questions: SourceQuestion[] },
  ctx: EngineContext,
): EngineResult {
  const refusal = startRefusal(current, action.playerId, ctx);
  if (refusal) return refusal;

  const { questionCount } = current.settings;
  const needed = questionCount + SHOOTOUT_RESERVE;
  if (action.questions.length < needed) {
    return {
      ok: false,
      code: "notEnoughQuestions",
      message: `Not enough questions for a ${questionCount}-question game (${action.questions.length} available)`,
    };
  }

  const state = structuredClone(current);
  const kept = action.questions.slice(0, questionsToPick(current.settings));
  state.questions = kept.map((source, index): GameQuestionState => {
    const isMain = index < questionCount;
    return {
      id: ctx.newId(),
      sourceQuestionId: source.id,
      position: index + 1,
      phase: isMain ? "main" : "shootout",
      shootoutQuestion: isMain ? null : index - questionCount + 1,
      status: "pending",
      endReason: null,
      snapshot: buildSnapshot(source, ctx.random),
      winnerPlayerId: null,
      startedAt: null,
      endsAt: null,
      endedAt: null,
      attempts: {},
    };
  });

  state.status = "inProgress";
  state.phase = "main";
  state.startedAt = ctx.now;
  state.lastActivityAt = ctx.now;

  const effects: Effect[] = [
    broadcast("game:started", {
      settings: state.settings,
      totalQuestions: questionCount,
      firstQuestionAt: ctx.now,
      stateVersion: nextVersion(state),
    }),
    ...activateQuestion(state, 0, ctx),
  ];
  return { ok: true, state, effects };
}

// ─── Answers (§7 steps 6–7, G9, G20) ─────────────────────────────────

// A player picks an option. One attempt per question: a wrong answer locks them out of it. The first
// correct answer wins the point and closes the question, as does the last connected player's wrong one.
export function submitAnswer(
  current: RoomState,
  action: { playerId: string; questionId: string; optionId: OptionId },
  ctx: EngineContext,
): EngineResult {
  const live = current.questions[current.currentQuestionIndex];
  // Only the live question takes answers; an old or unknown question id is treated as closed.
  if (current.stage !== "question" || live?.id !== action.questionId || live.status !== "active") {
    return { ok: false, code: "questionClosed" };
  }
  // Answers that arrive within the grace period after the deadline still count (G9).
  if (ctx.now > live.endsAt! + ANSWER_GRACE_MS) return { ok: false, code: "questionClosed" };

  // Spectating hosts and players who left can't answer (unknown ids are treated the same).
  const player = current.players.find((p) => p.id === action.playerId);
  if (!player || player.role !== "player" || player.status !== "active") {
    return { ok: false, code: "notPlaying" };
  }
  // In a shootout only the contenders answer; everyone else watches (§24.2).
  if (live.phase === "shootout" && player.shootoutStatus !== "contender") {
    return { ok: false, code: "notInShootout" };
  }
  if (live.attempts[player.id]) return { ok: false, code: "alreadyAnswered" };

  const state = structuredClone(current);
  const question = state.questions[state.currentQuestionIndex]!;
  const correct = action.optionId === question.snapshot.correctOptionId;
  question.attempts[player.id] = {
    optionId: action.optionId,
    correct,
    receivedAt: ctx.now,
    responseTimeMs: ctx.now - question.startedAt!,
  };
  state.lastActivityAt = ctx.now;

  // Private: nobody else learns who answered, or how (§24.1).
  const effects: Effect[] = [
    {
      type: "send",
      playerId: player.id,
      event: "answer:feedback",
      payload: { questionId: question.id, correct, lockedOut: !correct },
    },
  ];

  if (correct) {
    // The point goes to the main-game score, or to shootout points in a shootout (§24.2).
    const winner = state.players.find((p) => p.id === player.id)!;
    if (question.phase === "main") winner.score += 1;
    else winner.shootoutPoints += 1;
    question.winnerPlayerId = winner.id;

    effects.push(
      {
        type: "send",
        playerId: winner.id,
        event: "score:update",
        payload: { score: winner.score, shootoutPoints: winner.shootoutPoints },
      },
      ...closeQuestion(state, "correctAnswer", ctx),
    );
  } else if (everyoneLockedOut(state, question)) {
    effects.push(...closeQuestion(state, "allLockedOut", ctx));
  }
  return { ok: true, state, effects };
}

// The deadline timer fired. Closes the question if it is still live; an old timer for a question
// that already closed changes nothing (G9).
export function questionDeadlinePassed(
  current: RoomState,
  action: { questionId: string },
  ctx: EngineContext,
): EngineResult {
  const live = current.questions[current.currentQuestionIndex];
  if (current.stage !== "question" || live?.id !== action.questionId || live.status !== "active") {
    return { ok: true, state: current, effects: [] };
  }

  const state = structuredClone(current);
  return { ok: true, state, effects: closeQuestion(state, "timeout", ctx) };
}

// ─── Reveal (§24.1) ──────────────────────────────────────────────────

// The reveal timer fired: show the next main-game question, or after the last one, finish the game.
export function revealOver(current: RoomState, ctx: EngineContext): EngineResult {
  // An old timer, e.g. after the host ended the game, changes nothing (G9).
  if (current.stage !== "reveal" || current.nextQuestionAt === null) {
    return { ok: true, state: current, effects: [] };
  }
  // Never send the next question early: a timer that fires too soon is set again for the right time.
  if (ctx.now < current.nextQuestionAt) {
    const timer = { slot: "progress", kind: "revealOver" } as const;
    return {
      ok: true,
      state: current,
      effects: [{ type: "setTimer", at: current.nextQuestionAt, timer }],
    };
  }

  const nextIndex = current.currentQuestionIndex + 1;
  const state = structuredClone(current);
  if (state.phase === "shootout") return { ok: true, state, effects: continueShootout(state, ctx) };

  const effects =
    state.questions[nextIndex]?.phase === "main"
      ? activateQuestion(state, nextIndex, ctx)
      : finishMainGame(state, "completed", ctx);
  return { ok: true, state, effects };
}

// ─── Shootout (§24.2) ────────────────────────────────────────────────

// Starts the tie-break among the players level at the top. Everyone sees who is tied and the rules
// during a short intro, then the first reserved question goes live. Main-game scores don't change.
// Changes `state` in place; callers pass their own copy.
function startShootout(
  state: RoomState,
  contenders: PlayerState[],
  endReason: RoomEndReason,
  ctx: EngineContext,
): Effect[] {
  const contenderIds = contenders.map((player) => player.id);
  for (const player of state.players) {
    if (contenderIds.includes(player.id)) player.shootoutStatus = "contender";
  }

  const firstQuestionAt = ctx.now + SHOOTOUT_INTRO_MS;
  // Why the main game ended (completed, or the host ended it early), kept for the final results.
  state.endReason = endReason;
  state.phase = "shootout";
  state.stage = "shootoutIntro";
  // Reused for the intro, so a restart can wait out the rest of it (G10).
  state.nextQuestionAt = firstQuestionAt;
  state.lastActivityAt = ctx.now;

  return [
    broadcast("shootout:started", {
      contenderIds,
      tiedScore: contenders[0]!.score,
      winsNeeded: SHOOTOUT_WINS_NEEDED,
      maxQuestions: state.questions.filter((q) => q.phase === "shootout").length,
      firstQuestionAt,
      stateVersion: nextVersion(state),
    }),
    {
      type: "setTimer",
      at: firstQuestionAt,
      timer: { slot: "progress", kind: "shootoutIntroOver" },
    },
  ];
}

// The intro timer fired: show the first shootout question. Like the reveal, never early.
export function shootoutIntroOver(current: RoomState, ctx: EngineContext): EngineResult {
  if (current.stage !== "shootoutIntro" || current.nextQuestionAt === null) {
    return { ok: true, state: current, effects: [] };
  }
  if (ctx.now < current.nextQuestionAt) {
    const timer = { slot: "progress", kind: "shootoutIntroOver" } as const;
    return {
      ok: true,
      state: current,
      effects: [{ type: "setTimer", at: current.nextQuestionAt, timer }],
    };
  }

  const state = structuredClone(current);
  // The first reserved question. Not simply the next one: the host may have ended the main game early.
  const first = state.questions.findIndex((q) => q.phase === "shootout");
  return { ok: true, state, effects: activateQuestion(state, first, ctx) };
}

// After a shootout question's reveal (decided 2026-12-11: the reveal is shown even after the winning
// point): a contender with 2 points wins; otherwise the next reserved question; and when there are
// none left, the limit rule decides. Changes `state` in place; callers pass their own copy.
function continueShootout(state: RoomState, ctx: EngineContext): Effect[] {
  const contenders = state.players.filter((p) => p.shootoutStatus === "contender");
  const champion = contenders.find((p) => p.shootoutPoints >= SHOOTOUT_WINS_NEEDED);
  if (champion) return finishShootout(state, [champion], ctx);

  const nextIndex = state.currentQuestionIndex + 1;
  if (state.questions[nextIndex]?.phase === "shootout")
    return activateQuestion(state, nextIndex, ctx);

  // No questions left: the limit rule decides.
  return finishShootout(state, shootoutLeaders(state), ctx);
}

// The limit rule (§24.2): the contenders still in with the most shootout points. More than one
// means they share the win.
function shootoutLeaders(state: RoomState): PlayerState[] {
  const contenders = state.players.filter((p) => p.shootoutStatus === "contender");
  const topPoints = Math.max(...contenders.map((p) => p.shootoutPoints));
  return contenders.filter((p) => p.shootoutPoints === topPoints);
}

// Announces the shootout result, then the final results. One winner is "won"; several is "shared".
// endReason defaults to why the main game ended, recorded when the shootout started.
// Changes `state` in place; callers pass their own copy.
function finishShootout(
  state: RoomState,
  winners: PlayerState[],
  ctx: EngineContext,
  endReason: RoomEndReason = state.endReason ?? "completed",
): Effect[] {
  const winnerIds = winners.map((p) => p.id);
  for (const player of state.players) {
    if (winnerIds.includes(player.id)) player.shootoutStatus = "winner";
  }

  // Everyone who was in the shootout, including anyone who dropped out, with their final points.
  const contenderIds = state.players.filter((p) => p.shootoutStatus !== "none").map((p) => p.id);
  const points = Object.fromEntries(
    state.players.filter((p) => contenderIds.includes(p.id)).map((p) => [p.id, p.shootoutPoints]),
  );
  const questionsPlayed = state.questions.filter(
    (q) => q.phase === "shootout" && q.status !== "pending",
  ).length;
  const result = winners.length === 1 ? "won" : "shared";

  return [
    broadcast("shootout:finished", {
      result,
      winnerIds,
      points,
      questionsPlayed,
      stateVersion: nextVersion(state),
    }),
    ...finishRoom(state, ctx, {
      endReason,
      decidedBy: result === "won" ? "shootout" : "shared",
      winnerIds,
      shootout: { contenderIds, points, questionsPlayed },
    }),
  ];
}

// ─── Finish (§7 step 10, §24.2) ──────────────────────────────────────

// Ranks the main game. A single top scorer wins. Two or more level at the top (even on 0 points,
// decided 2026-12-11) play a shootout instead, except in an abandoned game, where nobody is there to
// play it, so they share the win (decided 2026-12-11). The same goes for a game finished after a
// restart (decided 2026-12-12). Players who left are listed with their score
// but can't win, as in the shootout (§24.2). Changes `state` in place; callers pass their own copy.
function finishMainGame(state: RoomState, endReason: RoomEndReason, ctx: EngineContext): Effect[] {
  const active = answeringPlayers(state);
  const topScore = Math.max(...active.map((player) => player.score));
  const leaders = active.filter((player) => player.score === topScore);

  if (leaders.length > 1 && endReason !== "abandoned" && endReason !== "serverRestart") {
    return startShootout(state, leaders, endReason, ctx);
  }
  return finishRoom(state, ctx, {
    endReason,
    decidedBy: leaders.length > 1 ? "shared" : "score",
    winnerIds: leaders.map((player) => player.id),
    shootout: null,
  });
}

// Ends the game and sends the results: the only message with everyone's scores (§24.1). Each winner
// gets a win in this room. Changes `state` in place; callers pass their own copy.
function finishRoom(
  state: RoomState,
  ctx: EngineContext,
  result: Omit<RoomEvents["game:finished"], "standings" | "stateVersion">,
): Effect[] {
  for (const player of state.players) {
    if (result.winnerIds.includes(player.id)) player.wins += 1;
  }
  state.status = "finished";
  state.stage = "results";
  state.endReason = result.endReason;
  state.decidedBy = result.decidedBy;
  state.nextQuestionAt = null;
  state.endedAt = ctx.now;
  state.lastActivityAt = ctx.now;

  return [
    broadcast("game:finished", {
      ...result,
      standings: standingsOf(state),
      stateVersion: nextVersion(state),
    }),
  ];
}

// Everyone who played, including leavers; never a spectating host. Highest score first, then join order.
function standingsOf(state: RoomState): RoomEvents["game:finished"]["standings"] {
  return state.players
    .filter((player) => player.role === "player")
    .sort((a, b) => b.score - a.score || a.joinOrder - b.joinOrder)
    .map(({ id, displayName, score, status, wins }) => ({
      playerId: id,
      displayName,
      score,
      status,
      wins,
    }));
}

// ─── Ending early (§7 step 10, G9) ───────────────────────────────────

// The host ends the game early. A live question closes as gameEnded and everyone goes straight to
// the results, with no reveal (decided 2026-12-11): game:finished takes the place of question:closed.
// The game is ranked on the scores so far. Ending a game that isn't running changes nothing.
export function endGame(
  current: RoomState,
  action: { playerId: string },
  ctx: EngineContext,
): EngineResult {
  if (action.playerId !== current.hostPlayerId) return { ok: false, code: "notHost" };
  if (current.status !== "inProgress") return { ok: true, state: current, effects: [] };

  const state = structuredClone(current);
  return { ok: true, state, effects: stopGame(state, "hostEnded", ctx) };
}

// Stops the game at once: a live question closes as gameEnded (no reveal), the timer is cancelled so
// it can't fire after the results, and the game is decided on what has happened so far: the main
// game on scores, a shootout by the limit rule (§24.2). Changes `state` in place; callers pass their
// own copy. `winners` overrides the shootout's limit rule (the last contender left wins outright).
function stopGame(
  state: RoomState,
  endReason: RoomEndReason,
  ctx: EngineContext,
  winners?: PlayerState[],
): Effect[] {
  const live = state.questions[state.currentQuestionIndex];
  if (state.stage === "question" && live?.status === "active") {
    live.status = "unanswered";
    live.endReason = "gameEnded";
    live.endedAt = ctx.now;
  }
  const finish =
    state.phase === "shootout"
      ? finishShootout(state, winners ?? shootoutLeaders(state), ctx, endReason)
      : finishMainGame(state, endReason, ctx);
  return [{ type: "clearTimer", slot: "progress" }, ...finish];
}

// ─── Rematch ─────────────────────────────────────────────────────────

// Why this player can't start a rematch now, or null if they can. Lets the caller check before
// reading the question bank for the new settings.
export function rematchRefusal(
  current: RoomState,
  playerId: string,
): Extract<EngineResult, { ok: false }> | null {
  if (current.status !== "finished") return { ok: false, code: "gameNotFinished" };
  if (playerId !== current.hostPlayerId) return { ok: false, code: "notHost" };
  return null;
}

// The host plays again in the same room once the game has finished. Everyone still in the room goes
// back to the lobby with their score cleared but their wins kept; players who left are removed, as in
// a lobby. New players may join again until the next start. Each player is sent the full room state,
// since nearly everything on their screen changes.
export function rematch(
  current: RoomState,
  action: { playerId: string; settings: GameSettings },
  ctx: EngineContext,
): EngineResult {
  const refusal = rematchRefusal(current, action.playerId);
  if (refusal) return refusal;

  const staying = current.players.filter((p) => p.status === "active");
  const seats = staying.filter((p) => p.role === "player").length;
  if (action.settings.maxPlayers < seats) {
    return {
      ok: false,
      code: "validationError",
      message: `maxPlayers: There are already ${seats} players in the room`,
    };
  }

  const state = structuredClone(current);
  state.players = state.players
    .filter((p) => p.status === "active")
    .map((p) => ({ ...p, score: 0, shootoutStatus: "none", shootoutPoints: 0 }));
  state.status = "waiting";
  state.stage = "lobby";
  state.phase = "main";
  state.settings = action.settings;
  state.questions = [];
  state.currentQuestionIndex = -1;
  state.nextQuestionAt = null;
  state.endReason = null;
  state.decidedBy = null;
  state.startedAt = null;
  state.endedAt = null;
  state.lastActivityAt = ctx.now;
  state.gameNumber += 1;
  nextVersion(state);

  return { ok: true, state, effects: [{ type: "pushRoomState" }] };
}

// ─── Leaving and host changes (G2, G3) ───────────────────────────────

// Closes a lobby for good: its code stops working. Only lobbies close (a game finishes instead), so
// the stage stays "lobby". Changes `state` in place; callers pass their own copy.
function closeLobby(state: RoomState, ctx: EngineContext): void {
  state.status = "closed";
  state.endedAt = ctx.now;
}

// Makes the earliest-joined connected answering player the host (G3). If nobody is connected, the
// earliest-joined answering player still in the room takes it; if nobody is left, there is no host.
// Changes `state` in place; callers pass their own copy.
function transferHost(state: RoomState): Effect[] {
  const candidates = answeringPlayers(state).filter((p) => p.id !== state.hostPlayerId);
  const next = candidates.find((p) => p.connection === "connected") ?? candidates[0] ?? null;

  for (const player of state.players) player.isHost = player.id === next?.id;
  state.hostPlayerId = next?.id ?? null;
  if (!next) return [];
  return [
    broadcast("room:hostChanged", { hostPlayerId: next.id, stateVersion: nextVersion(state) }),
  ];
}

// A player leaves on purpose (room:leave). In the lobby they are removed; during a game they are
// marked left, keep their score for the results and stop counting as a player. A leaving host hands
// the role on at once. An empty lobby closes; a game with no players left finishes as abandoned
// (all decided 2026-12-11). After the game, on the results, they are marked left too, so a rematch
// doesn't take them back to the lobby, and a leaving host hands the role on so someone can start one.
// Leaving twice, or a closed room, changes nothing.
export function leave(
  current: RoomState,
  action: { playerId: string },
  ctx: EngineContext,
): EngineResult {
  const leaver = current.players.find((p) => p.id === action.playerId);
  if (!leaver || leaver.status === "left" || current.status === "closed") {
    return { ok: true, state: current, effects: [] };
  }

  const state = structuredClone(current);
  const wasHost = leaver.id === state.hostPlayerId;
  state.lastActivityAt = ctx.now;

  if (state.status === "finished") {
    state.players.find((p) => p.id === leaver.id)!.status = "left";
    const effects: Effect[] = [
      broadcast("room:playerLeft", { playerId: leaver.id, stateVersion: nextVersion(state) }),
    ];
    if (wasHost) effects.push(...transferHost(state));
    return { ok: true, state, effects };
  }

  if (state.status === "waiting") {
    state.players = state.players.filter((p) => p.id !== leaver.id);
  } else {
    const left = state.players.find((p) => p.id === leaver.id)!;
    left.status = "left";
    // A contender who leaves is out of the shootout (§24.2).
    if (left.shootoutStatus === "contender") left.shootoutStatus = "out";
  }

  const effects: Effect[] = [
    broadcast("room:playerLeft", { playerId: leaver.id, stateVersion: nextVersion(state) }),
  ];
  if (wasHost) effects.push(...transferHost(state));

  if (state.status === "waiting") {
    if (state.players.length === 0) closeLobby(state, ctx);
    return { ok: true, state, effects: [...effects, ...startAbandonTimer(current, state, ctx)] };
  }

  const live = state.questions[state.currentQuestionIndex]!;
  const contendersLeft = state.players.filter((p) => p.shootoutStatus === "contender");
  if (state.phase === "shootout" && contendersLeft.length === 1) {
    // Only one contender is still in, so they win straight away (decided 2026-12-11).
    effects.push(...stopGame(state, state.endReason ?? "completed", ctx, contendersLeft));
  } else if (answeringPlayers(state).length === 0) {
    effects.push(...stopGame(state, "abandoned", ctx));
  } else if (
    state.stage === "question" &&
    live.status === "active" &&
    everyoneLockedOut(state, live)
  ) {
    // The leaver was the last player who hadn't answered yet (G4).
    effects.push(...closeQuestion(state, "allLockedOut", ctx));
  }
  effects.push(...startAbandonTimer(current, state, ctx));
  return { ok: true, state, effects };
}

// ─── Connections (G3, G4) ────────────────────────────────────────────

// How long the host may be disconnected before the role moves on (G3).
export const HOST_TRANSFER_MS = 60_000;
// How long a room may have nobody connected before a game is abandoned or a lobby closes (G3).
export const ABANDON_MS = 10 * 60_000;

// True when nobody still in the room is connected. A connected spectating host counts as someone
// being there (decided 2026-12-11): they are still running the game and can end it.
function nobodyConnected(state: RoomState): boolean {
  return state.players.every((p) => p.status === "left" || p.connection === "disconnected");
}

// Starts the abandon timer when an action takes the room from "someone connected" to "nobody
// connected" and the room is still open.
function startAbandonTimer(before: RoomState, after: RoomState, ctx: EngineContext): Effect[] {
  const open = after.status === "waiting" || after.status === "inProgress";
  if (!open || nobodyConnected(before) || !nobodyConnected(after)) return [];
  return [
    { type: "setTimer", at: ctx.now + ABANDON_MS, timer: { slot: "abandon", kind: "abandon" } },
  ];
}

// True while players are still in the room and its host matters: a lobby, a game, or the results
// (where the host can start a rematch).
function hostedRoom(state: RoomState): boolean {
  return state.status !== "closed";
}

// A player's socket dropped. They stay in the room with their score. A disconnected host has
// HOST_TRANSFER_MS to come back before the role moves on, on the results too, so someone else can
// start a rematch. A disconnected player doesn't hold a question open (G4), so this can close it as
// all locked out.
export function playerDisconnected(
  current: RoomState,
  action: { playerId: string },
  ctx: EngineContext,
): EngineResult {
  const player = current.players.find((p) => p.id === action.playerId);
  if (
    !player ||
    player.status === "left" ||
    player.connection === "disconnected" ||
    !hostedRoom(current)
  ) {
    return { ok: true, state: current, effects: [] };
  }

  const state = structuredClone(current);
  const updated = state.players.find((p) => p.id === player.id)!;
  updated.connection = "disconnected";
  updated.disconnectedAt = ctx.now;
  state.lastActivityAt = ctx.now;

  const effects: Effect[] = [
    broadcast("room:playerDisconnected", { playerId: player.id, stateVersion: nextVersion(state) }),
  ];
  if (player.id === state.hostPlayerId) {
    effects.push({
      type: "setTimer",
      at: ctx.now + HOST_TRANSFER_MS,
      timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: player.id },
    });
  }
  effects.push(...startAbandonTimer(current, state, ctx));

  const live = state.questions[state.currentQuestionIndex];
  if (state.stage === "question" && live?.status === "active" && everyoneLockedOut(state, live)) {
    effects.push(...closeQuestion(state, "allLockedOut", ctx));
  }
  return { ok: true, state, effects };
}

// A disconnected player is back. A host who returns in time keeps the role; one who was replaced
// comes back as a normal player (G3). On the results, a host who has been gone for HOST_TRANSFER_MS
// with nobody else there to take over hands the role to whoever comes back first.
export function playerReconnected(
  current: RoomState,
  action: { playerId: string },
  ctx: EngineContext,
): EngineResult {
  const player = current.players.find((p) => p.id === action.playerId);
  if (
    !player ||
    player.status === "left" ||
    player.connection === "connected" ||
    !hostedRoom(current)
  ) {
    return { ok: true, state: current, effects: [] };
  }

  const state = structuredClone(current);
  const updated = state.players.find((p) => p.id === player.id)!;
  updated.connection = "connected";
  updated.disconnectedAt = null;
  state.lastActivityAt = ctx.now;

  const effects: Effect[] = [
    broadcast("room:playerReconnected", { playerId: player.id, stateVersion: nextVersion(state) }),
  ];
  if (player.id === state.hostPlayerId) effects.push({ type: "clearTimer", slot: "hostTransfer" });
  // Someone is back, so the room isn't abandoned.
  if (nobodyConnected(current)) effects.push({ type: "clearTimer", slot: "abandon" });

  const host = state.players.find((p) => p.id === state.hostPlayerId);
  if (
    state.status === "finished" &&
    host?.disconnectedAt != null &&
    ctx.now - host.disconnectedAt >= HOST_TRANSFER_MS
  ) {
    effects.push(...transferHost(state));
  }
  return { ok: true, state, effects };
}

// The abandon timer fired: nobody has been connected for ABANDON_MS (G3). A game stops at once as
// abandoned (like everyone leaving); a lobby closes. If anyone came back, nothing happens.
export function abandonDue(current: RoomState, ctx: EngineContext): EngineResult {
  const open = current.status === "waiting" || current.status === "inProgress";
  if (!open || !nobodyConnected(current)) return { ok: true, state: current, effects: [] };

  const state = structuredClone(current);
  state.lastActivityAt = ctx.now;
  if (state.status === "waiting") {
    closeLobby(state, ctx);
    return { ok: true, state, effects: [] };
  }
  return { ok: true, state, effects: stopGame(state, "abandoned", ctx) };
}

// The host-transfer timer fired: the host has been disconnected for HOST_TRANSFER_MS. The role goes
// to the earliest-joined connected answering player. If nobody else is connected either, the host
// keeps it for now and the timer is set again, except on the results: there the next player to come
// back takes the role (playerReconnected), so a room everyone has left doesn't keep a timer going.
// An old timer (the host came back, or changed) does nothing.
export function hostTransferDue(
  current: RoomState,
  action: { hostPlayerId: string },
  ctx: EngineContext,
): EngineResult {
  const host = current.players.find((p) => p.id === current.hostPlayerId);
  if (
    !hostedRoom(current) ||
    !host ||
    host.id !== action.hostPlayerId ||
    host.connection === "connected"
  ) {
    return { ok: true, state: current, effects: [] };
  }

  const someoneConnected = answeringPlayers(current).some(
    (p) => p.id !== host.id && p.connection === "connected",
  );
  if (!someoneConnected && current.status === "finished") {
    return { ok: true, state: current, effects: [] };
  }
  if (!someoneConnected) {
    const timer = { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: host.id } as const;
    return {
      ok: true,
      state: current,
      effects: [{ type: "setTimer", at: ctx.now + HOST_TRANSFER_MS, timer }],
    };
  }

  const state = structuredClone(current);
  state.lastActivityAt = ctx.now;
  return { ok: true, state, effects: transferHost(state) };
}

// ─── Restart recovery (G10) ──────────────────────────────────────────

// A game idle for longer than this when the server starts is finished instead of resumed (G10).
export const RESTART_IDLE_MS = 10 * 60_000;

// The server has just started and is taking a running game back from the database (G10). A game
// nobody had touched for RESTART_IDLE_MS finishes at once as serverRestart, ranked like an abandoned
// game (decided 2026-12-12). Any other game carries on: the restart dropped every socket, so everyone
// is marked disconnected from now (decided 2026-12-12) until their browser reconnects, and every
// timer the game needs is set again. A timer whose time has passed fires straight away, so an
// overdue question closes as a timeout and the game moves on. Nothing is sent: nobody is connected yet.
export function serverRestarted(current: RoomState, ctx: EngineContext): EngineResult {
  if (current.status !== "inProgress") return { ok: true, state: current, effects: [] };

  const state = structuredClone(current);
  if (ctx.now - current.lastActivityAt > RESTART_IDLE_MS) {
    return { ok: true, state, effects: stopGame(state, "serverRestart", ctx) };
  }

  // Players who were already disconnected keep the time they dropped, so their timers run on.
  for (const player of state.players) {
    if (player.status === "active" && player.connection === "connected") {
      player.connection = "disconnected";
      player.disconnectedAt = ctx.now;
    }
  }
  return { ok: true, state, effects: timersFor(state) };
}

// Every timer a running game needs, worked out from its state alone.
function timersFor(state: RoomState): Effect[] {
  const effects: Effect[] = [];
  const live = state.questions[state.currentQuestionIndex];
  if (state.stage === "question" && live?.endsAt != null) {
    effects.push({
      type: "setTimer",
      at: live.endsAt + ANSWER_GRACE_MS,
      timer: { slot: "progress", kind: "questionDeadline", questionId: live.id },
    });
  } else if (state.stage === "reveal" && state.nextQuestionAt !== null) {
    effects.push({
      type: "setTimer",
      at: state.nextQuestionAt,
      timer: { slot: "progress", kind: "revealOver" },
    });
  } else if (state.stage === "shootoutIntro" && state.nextQuestionAt !== null) {
    effects.push({
      type: "setTimer",
      at: state.nextQuestionAt,
      timer: { slot: "progress", kind: "shootoutIntroOver" },
    });
  }

  const host = state.players.find((p) => p.id === state.hostPlayerId);
  if (host?.disconnectedAt != null) {
    effects.push({
      type: "setTimer",
      at: host.disconnectedAt + HOST_TRANSFER_MS,
      timer: { slot: "hostTransfer", kind: "hostTransfer", hostPlayerId: host.id },
    });
  }

  // Nobody has been connected since the last one dropped.
  if (nobodyConnected(state)) {
    const lastDrop = Math.max(
      ...state.players.filter((p) => p.status === "active").map((p) => p.disconnectedAt ?? 0),
    );
    effects.push({
      type: "setTimer",
      at: lastDrop + ABANDON_MS,
      timer: { slot: "abandon", kind: "abandon" },
    });
  }
  return effects;
}

// ─── Cleanup (G11) ───────────────────────────────────────────────────

// A lobby with no activity for this long is closed by the cleanup sweep (G11).
export const LOBBY_IDLE_MS = 2 * 60 * 60_000;

// The cleanup sweep found a lobby that looked idle for LOBBY_IDLE_MS (G11): close it. The time is
// checked again here, so a lobby someone joined in the meantime stays open.
export function lobbyExpired(current: RoomState, ctx: EngineContext): EngineResult {
  if (current.status !== "waiting" || ctx.now - current.lastActivityAt < LOBBY_IDLE_MS) {
    return { ok: true, state: current, effects: [] };
  }
  const state = structuredClone(current);
  closeLobby(state, ctx);
  return { ok: true, state, effects: [] };
}

// ─── The full room state (G19, §24.1) ────────────────────────────────

// Everything one player may see of the room, for room:join and room:state, or null if they aren't in
// it. The question, the reveal and the results are built by the same code as the live messages, so a
// refresh shows exactly what everyone else saw. Only this player's own score, until the results.
export function buildRoomView(
  state: RoomState,
  playerId: string,
  now: number,
): RoomStateData | null {
  const me = state.players.find((p) => p.id === playerId);
  if (!me) return null;

  const current = state.questions[state.currentQuestionIndex];
  const attempt = current?.attempts[playerId];
  const shootoutQuestions = state.questions.filter((q) => q.phase === "shootout").length;

  return {
    roomCode: state.code,
    status: state.status,
    stage: state.stage,
    phase: state.phase,
    settings: state.settings,
    gameNumber: state.gameNumber,
    hostPlayerId: state.hostPlayerId,
    players: state.players.map(({ id, displayName, isHost, role, status, connection, wins }) => ({
      id,
      displayName,
      isHost,
      role,
      status,
      connection,
      wins,
    })),
    me: {
      playerId: me.id,
      role: me.role,
      score: me.score,
      shootoutStatus: me.shootoutStatus,
      shootoutPoints: me.shootoutPoints,
      attempt: !attempt ? "none" : attempt.correct ? "correct" : "wrong",
    },
    question:
      state.stage === "question" && current?.status === "active"
        ? questionPayload(state, current)
        : null,
    lastClosed: state.stage === "reveal" && current ? closedPayload(state, current) : null,
    shootout:
      state.phase === "shootout"
        ? {
            // Everyone who was in it, including anyone who has dropped out.
            contenderIds: state.players.filter((p) => p.shootoutStatus !== "none").map((p) => p.id),
            winsNeeded: SHOOTOUT_WINS_NEEDED,
            maxQuestions: shootoutQuestions,
          }
        : null,
    results: state.status === "finished" ? gameResults(state) : null,
    nextQuestionAt: state.nextQuestionAt,
    serverNow: now,
    stateVersion: state.stateVersion,
  };
}

// The final results of a finished game, worked out again from its state: the same as game:finished,
// for room:state and GET /api/rooms/:code/results. A shootout's winners are marked on the players;
// otherwise the top scorers still in the game won.
export function gameResults(state: RoomState): Omit<RoomEvents["game:finished"], "stateVersion"> {
  const inShootout = state.players.filter((p) => p.shootoutStatus !== "none");
  const shootoutWinners = inShootout.filter((p) => p.shootoutStatus === "winner");
  const active = answeringPlayers(state);
  const topScore = Math.max(...active.map((p) => p.score));
  const winners =
    shootoutWinners.length > 0 ? shootoutWinners : active.filter((p) => p.score === topScore);

  return {
    endReason: state.endReason!,
    decidedBy: state.decidedBy!,
    winnerIds: winners.map((p) => p.id),
    standings: standingsOf(state),
    shootout:
      inShootout.length > 0
        ? {
            contenderIds: inShootout.map((p) => p.id),
            points: Object.fromEntries(inShootout.map((p) => [p.id, p.shootoutPoints])),
            questionsPlayed: state.questions.filter(
              (q) => q.phase === "shootout" && q.status !== "pending",
            ).length,
          }
        : null,
  };
}
