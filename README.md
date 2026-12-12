# QuickDraw — Backend

Express + Socket.IO + Prisma (PostgreSQL/Neon) API for the QuickDraw multiplayer trivia game.
Frontend lives in `../quickdraw-frontend`.

## Getting started

```bash
pnpm install
cp .env.example .env   # then fill in DATABASE_URL, DIRECT_URL and GUEST_TOKEN_SECRET
pnpm dev               # http://localhost:4000/api/health
```

## Scripts

| Script                                           | What it does                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                       | Run the server with reload                                                                                |
| `pnpm build` / `pnpm start`                      | Compile to `dist/` and run it                                                                             |
| `pnpm lint` / `pnpm typecheck` / `pnpm test`     | Checks (Vitest for tests)                                                                                 |
| `pnpm test:coverage`                             | Tests plus a coverage report (which code no test runs); HTML in `coverage/`                               |
| `pnpm db:migrate`                                | Create/apply a migration (`prisma migrate dev`)                                                           |
| `pnpm db:studio`                                 | Browse the database                                                                                       |
| `pnpm bots [--bots N] [--tie]`                   | Bots play a game against a running server (`--tie`: the host ends at 0–0, so a shootout runs)             |
| `pnpm sentry:test`                               | Sends one test error to Sentry (needs `SENTRY_DSN`)                                                       |
| `pnpm load [--rooms 10] [--bots 8] [--rounds 3]` | Load test: the server in-process, rounds of bot games at once; fails on any logged error or memory growth |

## Layout (guide §4)

```
prisma/schema.prisma   models go here (§5 + G24)
src/config/env.ts      Zod-validated environment
src/modules/           rooms, players, questions, games, leaderboard
src/modules/games/     game rules (engine), GameManager, room queue: no database code (ESLint)
src/modules/game-store/ saving and loading games in PostgreSQL (GameStore)
src/sockets/           Socket.IO server and handlers
src/middleware/  src/utils/
src/app.ts             Express app
src/server.ts          HTTP + Socket.IO entry point
```

## Decisions

Gameplay rules for version one, taken from guide §23 and §24. If a rule changes, update it here the same day.

### Questions (G1)

- Multiple-choice only: exactly 4 options and exactly 1 correct option.
- Each live room uses the Socket.IO room `room:<CODE>`, e.g. `room:K7QX2M`.

### Lobby (G2)

- 2–12 answering players, including the host if they play (`maxPlayers`, default 12; a spectating host takes no seat). Starting with 1 player is allowed only when `NODE_ENV=development`.
- Display names: trimmed, repeated spaces squashed to one, 1–20 characters. Letters (any language), digits, spaces, emoji and `. , ' - _`. Unique in a room, ignoring case. A clash returns `nameTaken`.
- No late joining: joining a room that is not `waiting` returns `gameAlreadyStarted`. Reconnecting with an existing token is always allowed.
- Leaving (`room:leave`): in the lobby the player is removed. During a game they are marked `left`, keep their score for the results and stop counting as an active player. A player who left can't come back: after the `{ ok: true }` reply the server drops their socket.
- When the last person leaves a lobby, the room closes at once (`closed`) and its code stops working.
- When every answering player has left a game (a spectating host may still be there), it finishes at once as `abandoned`. Nobody wins, since leavers can't.

### Host (G3)

- When creating the room the host chooses to **play** (default) or **spectate**. Only the host can start or end the game either way.
- A **spectating host** runs and watches the game, for example on a big screen at a games night. They see the same screens as everyone: the question, the countdown, then the correct option when the question closes. They never answer (`notPlaying`), never score, are never ranked or in a shootout, and don't take a player seat (`maxPlayers` and the 2-player minimum count answering players only). Like everyone, they see the scores only when the game ends.
- During a game the server runs the questions, so a missing host never blocks play.
- If the host is disconnected for 60 seconds or leaves, the connected **answering** player who joined earliest becomes host (`room:hostChanged`). A leaving host hands the role on at once. If nobody is connected, the earliest-joined answering player still in the room takes it. The old host comes back as a normal player.
- After 60 seconds, the role only moves to someone who is **connected**. If nobody else is connected either, the host keeps it and the 60 seconds start again.
- A disconnected player stays in the room with their score. They don't hold a question open: if everyone still connected has answered wrong, it closes at once.
- If every player is disconnected for 10 minutes, the game finishes (`abandoned`), or a lobby is closed. A connected **spectating host counts** as someone still there. Anyone reconnecting within the 10 minutes cancels it. An abandoned game is ranked on the scores so far: players who only disconnected (not left) can still win.

### Answering and closing a question (G4, §24.1)

- One attempt per player per question. A wrong answer locks that player out of that question.
- The first correct answer earns 1 point and closes the question.
- A question also closes when time runs out, or when every active, connected player has answered wrong. Nobody gets a point. "Everyone locked out" needs at least one connected player: if nobody is connected, the question runs until time is up.
- After every close, everyone sees "answered" and the correct option for `revealDurationSec` (3–8 s, default 4), then the next question. The next question is never sent early.
- **The host ending the game is the exception:** a live question closes (`gameEnded`) and everyone goes **straight to the results**, with no reveal. The game is ranked on the scores so far.
- Nobody learns who answered correctly except the winner, who is told privately.

### Scores (§24.1)

- Scores stay hidden during play. Each player sees only their own score.
- All scores are revealed in the final results: highest score first, level players in the order they joined.
- `GET /api/rooms/:code/results` returns them again, but only for a finished game and only with a token for that room (a player who left mid-game included). Every other request gets the same 404 as an unknown room, so it can't be used to find out which codes exist (G17).
- A player who left during the game keeps their points in the final results (marked `left`) but **can't win**, the same rule as a contender leaving a shootout.

### Game settings (G5)

- Category, or **Mixed Bag** (`categoryId = null`).
- Question count: 10, 15, 20, 25 or 30 (default 10). See the changes table below.
- Question time: 10–60 seconds (default 20).
- Questions are picked at random. Starting needs `questionCount + 2` active questions, otherwise `notEnoughQuestions`.

### Tie-break shootout (§24.2)

- A single top scorer wins outright. If two or more players tie for the top score, they play a shootout. Main-game scores don't change.
- This includes a game where **everyone ends on 0**: every player still in the game plays the shootout, so there is always a winner.
- Only the tied players (contenders) answer. Anyone else gets `notInShootout`.
- Normal question rules apply. The first contender to answer **2** shootout questions correctly wins straight away.
- At most 5 shootout questions, never repeated from the main game. If nobody reaches 2, or the host ends the game, the most shootout points wins. A level top **shares** the win (the only shared win).
- If fewer than 5 questions were reserved (the bank had only `questionCount + 2` to `+ 4`), the shootout has that many, and players are told the real number.
- The winning point's question still gets its reveal, like every other question; the shootout result and final results follow when it ends.
- A disconnected contender stays in but can't answer, and a question doesn't wait for them. A contender who leaves is out. If only one is left, they win **straight away**: the live question closes and the results follow, with no reveal.
- If the host ends the game during the shootout, the live question closes and everyone goes straight to the results, decided by the limit rule.
- An abandoned game (everyone disconnected for 10 minutes) never starts a shootout: players level at the top **share** the win. A shootout in progress when the game is abandoned is decided by the limit rule.
- Each contender sees only their own shootout points.

### Live game state (G8)

- One backend instance in version one.
- The in-memory room state decides live play. Every action for a room runs through a per-room queue, so two actions for the same room never run at the same time.
- Every change is saved to PostgreSQL **before** it is sent to players. The database is the lasting record, used for restart recovery and results.
- The database also guards the winning answer: only one request can change a question from `active` to `answered`.

### Restart recovery (G10)

- At boot, before accepting connections, the server takes back every game in progress.
- A game nobody had touched for more than 10 minutes finishes as `serverRestart`, ranked like an abandoned game: players level at the top share the win, with no shootout. A shootout in progress is decided by the limit rule.
- Any other game carries on. The restart dropped every socket, so everyone is marked disconnected from the boot time until their browser reconnects (the 60-second host and 10-minute abandon rules then apply as usual).
- Every timer is set again for the time left. A question whose time ran out while the server was down closes as a timeout, with its reveal, and the game moves on.

### Cleanup (G11)

- A sweep runs in the server at boot and every 15 minutes (the free tier has no cron).
- A lobby with no activity for 2 hours is closed, and its code stops working.
- Finished **and closed** rooms are deleted 7 days after they ended, with their players, questions and answers.
- Finished and closed rooms are also dropped from the server's memory; they can still be loaded from the database until they are deleted.

### Realtime events (G18, G19)

- Event names and payloads live in `src/shared/events.ts`, which the frontend copies.
- Every client event ends with an acknowledgement: `{ ok: true, data }` or `{ ok: false, code, message }`.
- `room:join` sends nothing: the socket's ticket already says which player and room it is for.
- `answer:submit` sends exactly `{ questionId, optionId }`; anything else, including an extra key, gets `validationError`. Its result arrives as `answer:feedback` (to that player only) and `question:closed` (to everyone).
- `game:start` picks the questions on the server, after checking the player is the host and the lobby can start, so a refused start never touches the question bank.
- The full room state comes back in the `room:join` acknowledgement, and the server can also push it at any time as a `room:state` event.
- A player counts as connected from `room:join`, and as disconnected when their live socket drops. A tab replaced by a newer one doesn't count as a drop.
- Joining a lobby over REST runs in the room's queue, so a join and the host's start can never overlap: a player is either in the game or turned away with `gameAlreadyStarted`.
- The room state (`RoomStateData`) lists players without scores and only the player's own score, lock-out and shootout points. It holds the live question during a question, the last `question:closed` during a reveal (so a refresh shows the banner and leaks nothing, §24.1), the shootout's contenders once it starts, and the results once the game is over.

### Room codes (G12)

- 6 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (no look-alikes such as 0/O or 1/I/L), made with `crypto.randomInt`.
- User input is trimmed and upper-cased. If a new code already exists, try again (up to 5 times).
- Join links look like `/join?code=K7QX2M`.

### Guest tokens (G13, G14)

- The backend sets no cookies: the frontend (Vercel) and backend (Render) are on different sites, so many browsers would block them.
- Creating or joining a room returns a random token in the JSON reply. The token lives in an httpOnly cookie on the frontend's own site (`qd_session_<CODE>`), so browser scripts can't read it, and is only ever sent by the Next.js server, as `Authorization: Bearer <token>` for REST.
- The browser's socket authenticates with a single-use, 60-second ticket from `POST /api/rooms/:code/socket-ticket`. The handshake does not accept the token. (Frontend change request: _QuickDraw Backend - Socket Ticket.pdf_.)
- The database stores only `HMAC-SHA256(GUEST_TOKEN_SECRET, token)`, never the raw token. Tokens are never logged.
- One live socket per player (G15): when a player connects again (another tab or device), the old socket gets `session:replaced` and is dropped. The newest connection wins.

### Socket rate limits (G16, G28)

- Each socket may send 10 events a second, and at most 2 `answer:submit` a second (token buckets, so a short burst is fine). Extra events get `rateLimited`.
- The 10th refused event within 10 seconds disconnects the socket.
- Every refused action is logged as `action refused` with the room, player, event and reason code, never the payload.

### Security review (§17, G13–G18), signed off 2026-12-12

| Check                                                                     | Status                                                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Zod on every REST body and socket payload                                 | ✅ Strict schemas: unknown keys are refused (422 / `validationError`). Environment checked at boot.                       |
| Sockets authenticated                                                     | ✅ Single-use 60 s ticket only; the token is never accepted in the handshake (G13). One live socket per player (G15).     |
| Host-only actions checked on the server                                   | ✅ The engine checks start and end.                                                                                       |
| No trusted client fields (playerId, score, isHost, correct, winner, time) | ✅ The player comes from the ticket or token; scores, correctness and timing are server-side.                             |
| Correct answers hidden until the question ends                            | ✅ Strict message schemas and 300 random games checked on every step.                                                     |
| Parameterized database access                                             | ✅ Prisma only; the two raw queries are tagged templates (no `Unsafe`).                                                   |
| Tokens and tickets never logged or stored raw                             | ✅ HMAC hashes only; the logger hides them (tested).                                                                      |
| Rate limits (G16)                                                         | ✅ Create, join, lobby, results, categories, tickets (per IP and per player), and per-socket buckets.                     |
| CORS / Socket.IO origin                                                   | ✅ `FRONTEND_ORIGIN` only; must be `https://` in production.                                                              |
| Error contract (G18)                                                      | ✅ One envelope everywhere; no internals in replies.                                                                      |
| Server stays up when a handler fails                                      | ✅ Fixed in the review: socket handlers are guarded and game actions turn unexpected errors into `internalError`.         |
| Production setup                                                          | ✅ Fixed in the review: the server won't start in production without `FRONTEND_PROXY_SECRET` and an https frontend.       |
| Error tracking (G28)                                                      | ✅ Sentry when `SENTRY_DSN` is set: logged errors only, with allow-listed ids; no headers, cookies, bodies or user data.  |
| Dependencies                                                              | ✅ `pnpm audit`: no known vulnerabilities (2026-12-12).                                                                   |
| Accepted                                                                  | Socket handshake attempts aren't rate-limited (a bad ticket costs one in-memory hash). HTTPS comes from Render (Phase 8). |

### Changes from the guide

| Topic                       | Guide says                                                               | QuickDraw decision                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No-category option (G5)     | "mixed categories" (`categoryId = null`)                                 | Shown to players as **Mixed Bag**. Still stored as `categoryId = null`.                                                                                                                                                                                                                          |
| Question count (G5)         | Any number from 5 to 30, default 10                                      | One of **10, 15, 20, 25, 30**, default 10. Reject any other value with `validationError`.                                                                                                                                                                                                        |
| Display names (G2)          | Letters, digits, spaces, basic punctuation                               | Also **emoji**. Punctuation is only `. , ' - _` (no `!` or `?`). Repeated spaces are squashed to one. The 20-character limit counts characters as seen on screen (👨‍👩‍👧 = 1).                                                                                                                       |
| Error codes (G18)           | `VALIDATION_ERROR`, `NAME_TAKEN`, …                                      | **camelCase**: `validationError`, `nameTaken`, …                                                                                                                                                                                                                                                 |
| Validation status (G18)     | 400 for every bad request                                                | **422** `validationError` when the request is readable but a value breaks the rules. **400** `badRequest` when it cannot be read (broken JSON). A body over 10 KB gets 413 `badRequest`.                                                                                                         |
| Values sent to the frontend | ALL_CAPS enums (`IN_PROGRESS`), hyphenated events (`room:player-joined`) | **camelCase everywhere**: database enum values (`inProgress`, `allLockedOut`) and the part of an event name after the colon (`room:playerJoined`, `session:replaced`). JSON keys were already camelCase.                                                                                         |
| Rate limiting (G16)         | Count by client IP (`trust proxy`)                                       | The browser never calls this API: the Next.js server does, for every player. It sends the player's IP in `X-QuickDraw-Client-IP` together with `X-QuickDraw-Proxy-Secret`; the API trusts that IP only when the secret matches `FRONTEND_PROXY_SECRET`, otherwise it counts the caller's own IP. |
| Host role (new)             | The host always plays                                                    | The host chooses `hostRole`: `player` (default) or `spectator` (runs and watches, never answers or scores, takes no seat).                                                                                                                                                                       |
| Host ends the game (§24.1)  | The reveal is shown after every close                                    | Not when the host ends the game: players go straight to the results, and `game:finished` takes the place of `question:closed`.                                                                                                                                                                   |
| Leavers and the win (new)   | Only says a shootout contender who leaves is out                         | The same rule applies to the main game: a player who left keeps their points in the results but can't win.                                                                                                                                                                                       |

The shootout reserve still applies: starting a game needs at least `questionCount + 2` active questions in the chosen category (or across all categories for Mixed Bag).
