import type { RequestHandler } from "express";
import { prisma } from "../db/prisma.js";
import { hashGuestToken } from "../modules/players/player-token.js";
import { AppError } from "../utils/app-error.js";

// The player behind a request, found from their guest token. Trust this, never ids sent in the body.
export type AuthPlayer = {
  id: string;
  roomId: string;
  roomCode: string;
  isHost: boolean;
  status: "active" | "left";
};

// Teach TypeScript that Express requests can carry a player.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express's own types use this namespace.
  namespace Express {
    interface Request {
      // Set by requirePlayer; only present on routes that use it.
      player?: AuthPlayer;
    }
  }
}

// A token from createGuestToken: 32 random bytes in base64url are always 43 characters.
const BEARER_TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;

// The player whose token is in an `Authorization: Bearer <token>` header, or null if there is no
// valid one.
export async function playerFromAuthHeader(header: string | undefined): Promise<AuthPlayer | null> {
  const token = BEARER_TOKEN.exec(header ?? "")?.[1];
  if (!token) return null;

  const player = await prisma.gamePlayer.findUnique({
    where: { tokenHash: hashGuestToken(token) },
    select: {
      id: true,
      roomId: true,
      isHost: true,
      status: true,
      room: { select: { code: true } },
    },
  });
  if (!player) return null;

  return {
    id: player.id,
    roomId: player.roomId,
    roomCode: player.room.code,
    isHost: player.isHost,
    status: player.status,
  };
}

// Put this on a route to require `Authorization: Bearer <token>` (G13). Sets req.player, or replies 401 unauthorized.
export const requirePlayer: RequestHandler = async (req, _res, next) => {
  const player = await playerFromAuthHeader(req.headers.authorization);
  if (!player) throw new AppError("unauthorized");
  req.player = player;
  next();
};
