import type { z } from "zod";
import { prisma } from "../../db/prisma.js";
import { Prisma } from "../../generated/prisma/client.js";
import { allowedQuestionCounts } from "../../shared/game.js";
import {
  normalizeName,
  type createRoomBodySchema,
  type PlayerSessionData,
} from "../../shared/rooms.js";
import { AppError } from "../../utils/app-error.js";
import { createGuestToken } from "../players/player-token.js";
import { generateRoomCode } from "./room-code.js";

const MAX_CODE_ATTEMPTS = 5;

// Postgres refused a row because a unique column already had that value.
function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

// Throws unless the chosen category (or Mixed Bag) has enough active questions for questionCount + the shootout reserve.
// This is also the first query of the request, so it wakes up a sleeping database early (G25).
async function checkEnoughQuestions(
  categoryId: string | null,
  questionCount: number,
): Promise<void> {
  if (categoryId !== null) {
    const category = await prisma.category.findUnique({
      where: { id: categoryId },
      select: { id: true },
    });
    if (!category) throw new AppError("validationError", "categoryId: Unknown category");
  }

  const available = await prisma.question.count({
    where: { isActive: true, ...(categoryId !== null && { categoryId }) },
  });
  if (!allowedQuestionCounts(available).some((count) => count === questionCount)) {
    throw new AppError(
      "notEnoughQuestions",
      `Not enough questions for a ${questionCount}-question game (${available} available)`,
    );
  }
}

// Creates a room with its settings and the host player (POST /api/rooms).
// Returns the raw token once; only its hash is stored.
export async function createRoom(
  body: z.output<typeof createRoomBodySchema>,
): Promise<PlayerSessionData> {
  const { displayName, ...settings } = body;
  await checkEnoughQuestions(settings.categoryId, settings.questionCount);

  const { token, tokenHash } = createGuestToken();

  for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
    const code = generateRoomCode();
    try {
      // The room needs the host's id and the host needs the room's id, so: create both, then link them.
      const playerId = await prisma.$transaction(async (tx) => {
        const room = await tx.gameRoom.create({
          data: {
            code,
            ...settings,
            players: {
              create: {
                displayName,
                normalizedName: normalizeName(displayName),
                tokenHash,
                isHost: true,
                joinOrder: 1,
              },
            },
          },
          select: { id: true, players: { select: { id: true } } },
        });
        const hostId = room.players[0]!.id;
        await tx.gameRoom.update({ where: { id: room.id }, data: { hostPlayerId: hostId } });
        return hostId;
      });
      return { roomCode: code, playerId, token };
    } catch (err) {
      // In a brand-new room the only value that can clash is the code, so try another one.
      if (isUniqueViolation(err) && attempt < MAX_CODE_ATTEMPTS) continue;
      throw err;
    }
  }

  throw new AppError("internalError");
}
