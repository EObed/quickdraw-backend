// Plays a game with bots against a running server: `pnpm bots [--url URL] [--bots N] [--tie]`.
// Start the server first (`pnpm dev`). --tie makes the host end the game at 0–0 so a shootout runs.
// If FRONTEND_PROXY_SECRET is set (in .env), each bot counts as its own player for the rate limits.

import "dotenv/config";
import { parseArgs } from "node:util";
import { runBotGame } from "./bots/bot-game.js";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:4000" },
    bots: { type: "string", default: "4" },
    tie: { type: "boolean", default: false },
  },
});

const started = Date.now();
try {
  const result = await runBotGame({
    url: values.url,
    bots: Number(values.bots),
    tie: values.tie,
    proxySecret: process.env.FRONTEND_PROXY_SECRET,
    log: (line) => console.log(`· ${line}`),
  });
  const { finished } = result;
  console.log(
    `\n✓ Room ${result.roomCode} finished in ${Math.round((Date.now() - started) / 1000)} s`,
  );
  console.log(`  end: ${finished.endReason}, decided by ${finished.decidedBy}`);
  if (result.shootout) console.log(`  shootout: ${result.shootout.contenderIds.length} contenders`);
  for (const row of finished.standings) {
    const won = finished.winnerIds.includes(row.playerId) ? "  ← winner" : "";
    console.log(`  ${row.displayName}: ${row.score}${won}`);
  }
  console.log(`  ${result.answersSent} answers sent`);
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
