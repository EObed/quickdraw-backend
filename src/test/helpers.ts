import { prisma } from "../db/prisma.js";

// Deletes every room before a test. Cascades remove their players, questions and answers;
// the seeded categories and questions stay.
export async function resetGameData(): Promise<void> {
  await prisma.$executeRaw`TRUNCATE "GameRoom" CASCADE`;
}

let ipCounter = 0;

// A fresh fake IP for each request, sent as X-Forwarded-For, so tests don't share a rate-limit counter.
// Only the rate-limit tests reuse one IP on purpose.
export function nextIp(): string {
  ipCounter++;
  return `10.0.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}
