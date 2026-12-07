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

| Script | What it does |
| --- | --- |
| `pnpm dev` | Run the server with reload |
| `pnpm build` / `pnpm start` | Compile to `dist/` and run it |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | Checks (Vitest for tests) |
| `pnpm db:migrate` | Create/apply a migration (`prisma migrate dev`) |
| `pnpm db:studio` | Browse the database |

## Layout (guide §4)

```
prisma/schema.prisma   models go here (§5 + G24)
src/config/env.ts      Zod-validated environment
src/modules/           rooms, players, questions, games, leaderboard
src/sockets/           Socket.IO server and handlers
src/middleware/  src/utils/
src/app.ts             Express app
src/server.ts          HTTP + Socket.IO entry point
```

## Decisions

Record gameplay decisions from guide §23/§24 here (Phase 0.1).

### Changes from the guide

| Topic | Guide says | QuickDraw decision |
| --- | --- | --- |
| No-category option (G5) | "mixed categories" (`categoryId = null`) | Shown to players as **Mixed Bag**. Still stored as `categoryId = null`. |
| Question count (G5) | Any number from 5 to 30, default 10 | One of **10, 15, 20, 25, 30**, default 10. Reject any other value with `VALIDATION_ERROR`. |

The shootout reserve still applies: starting a game needs at least `questionCount + 2` active questions in the chosen category (or across all categories for Mixed Bag).
