import type { z } from "zod";
import { prisma } from "../../db/prisma.js";
import type { AuthPlayer } from "../../middleware/require-player.js";
import { PlayerRole, Prisma, RoomStatus } from "../../generated/prisma/client.js";
import type { RoomResultsData, SocketTicketData } from "../../shared/api.js";
import { allowedQuestionCounts } from "../../shared/game.js";
import {
  normalizeName,
  type createRoomBodySchema,
  type joinRoomBodySchema,
  type PlayerSessionData,
  type RoomLobbyData,
} from "../../shared/rooms.js";
import { AppError } from "../../utils/app-error.js";
import { createGuestToken } from "../players/player-token.js";
import { liveGames } from "../game-store/live-games.js";
import { PrismaGameStore } from "../game-store/prisma-game-store.js";
import { gameResults } from "../games/game.engine.js";
import { socketTickets } from "../players/socket-tickets.js";
import { generateRoomCode } from "./room-code.js";

const MAX_CODE_ATTEMPTS = 5;
// Reads finished games for their results.
const gameStore = new PrismaGameStore();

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
  const { displayName, hostRole, ...settings } = body;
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
                role: hostRole,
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

// Adds a player to a room that is still in its lobby (POST /api/rooms/:code/join).
// Expects a code that already passed roomCodeSchema.
export async function joinRoom(
  code: string,
  body: z.output<typeof joinRoomBodySchema>,
): Promise<PlayerSessionData> {
  const { token, tokenHash } = createGuestToken();
  const target = await prisma.gameRoom.findUnique({ where: { code }, select: { id: true } });
  if (!target) throw new AppError("roomNotFound");

  // In the room's queue, so the live game sees the new player and a start can't slip in between
  // (decided 2026-12-12). The checks below stay as the database's own guard.
  const savePlayer = async () => {
    try {
      return await prisma.$transaction(async (tx) => {
        // FOR UPDATE locks the room row until this transaction ends, so two people joining at the
        // same moment wait in line. Without it both could take the last seat or the same joinOrder.
        const [room] = await tx.$queryRaw<{ id: string; status: RoomStatus; maxPlayers: number }[]>`
          SELECT id, status, "maxPlayers" FROM "GameRoom" WHERE code = ${code} FOR UPDATE
        `;
        if (!room) throw new AppError("roomNotFound");
        if (room.status !== RoomStatus.waiting) throw new AppError("gameAlreadyStarted");

        // A spectating host doesn't take a player seat, but still has a join order.
        const [seatsTaken, players] = await Promise.all([
          tx.gamePlayer.count({ where: { roomId: room.id, role: PlayerRole.player } }),
          tx.gamePlayer.aggregate({ where: { roomId: room.id }, _max: { joinOrder: true } }),
        ]);
        if (seatsTaken >= room.maxPlayers) throw new AppError("roomFull");

        return tx.gamePlayer.create({
          data: {
            roomId: room.id,
            displayName: body.displayName,
            normalizedName: normalizeName(body.displayName),
            tokenHash,
            joinOrder: (players._max.joinOrder ?? 0) + 1,
          },
          select: { id: true, displayName: true, joinOrder: true },
        });
      });
    } catch (err) {
      // Unique (roomId, normalizedName): someone in this room already has that name, ignoring case.
      // (tokenHash is also unique, but 32 random bytes never repeat in practice.)
      if (isUniqueViolation(err)) throw new AppError("nameTaken");
      throw err;
    }
  };

  let playerId = "";
  const joined = await liveGames.join(target.id, async () => {
    const player = await savePlayer();
    playerId = player.id;
    return player;
  });
  if (!joined.ok) throw new AppError(joined.code);
  return { roomCode: code, playerId, token };
}

// A socket ticket for a player in this room (G13). The room must exist and not be closed (404, as for
// the lobby details); the token must belong to this room and the player must not have left (401).
// Any other status is fine, so a player can still reconnect to see the results.
export async function issueSocketTicket(
  code: string,
  player: AuthPlayer,
): Promise<SocketTicketData> {
  const room = await prisma.gameRoom.findUnique({ where: { code }, select: { status: true } });
  if (!room || room.status === RoomStatus.closed) throw new AppError("roomNotFound");
  if (player.roomCode !== code || player.status === "left") throw new AppError("unauthorized");
  return socketTickets.issue({ playerId: player.id, roomCode: code });
}

// The final results for GET /api/rooms/:code/results (G17): only for a finished game, and only for a
// player of that room. Every other case is roomNotFound, the same as an unknown code, so the
// endpoint can't be used to find out which codes exist.
export async function getRoomResults(
  code: string,
  player: AuthPlayer | null,
): Promise<RoomResultsData> {
  if (!player || player.roomCode !== code) throw new AppError("roomNotFound");
  const state = await gameStore.load(player.roomId);
  if (!state || state.status !== "finished") throw new AppError("roomNotFound");
  return { roomCode: code, ...gameResults(state) };
}

// Safe lobby details for GET /api/rooms/:code. A closed room counts as not found.
// Expects a code that already passed roomCodeSchema.
export async function getRoomLobby(code: string): Promise<RoomLobbyData> {
  const room = await prisma.gameRoom.findUnique({
    where: { code },
    // Pick each field on purpose, so a new column (or a token hash or score) can never leak by accident.
    select: {
      code: true,
      status: true,
      categoryId: true,
      category: { select: { name: true } },
      questionCount: true,
      questionDurationSec: true,
      revealDurationSec: true,
      maxPlayers: true,
      hostPlayerId: true,
      players: {
        select: { id: true, displayName: true, isHost: true, role: true, connectionStatus: true },
        orderBy: { joinOrder: "asc" },
      },
    },
  });
  if (!room || room.status === RoomStatus.closed) throw new AppError("roomNotFound");

  const { code: roomCode, category, ...rest } = room;
  return { roomCode, categoryName: category?.name ?? null, ...rest };
}
