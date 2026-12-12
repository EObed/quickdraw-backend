import { Router } from "express";
import type { SuccessResponse } from "../../shared/api.js";
import {
  createRoomBodySchema,
  joinRoomBodySchema,
  roomCodeSchema,
  type PlayerSessionData,
  type RoomLobbyData,
} from "../../shared/rooms.js";
import type { RoomResultsData, SocketTicketData } from "../../shared/api.js";
import {
  createRoomLimiter,
  joinRoomLimiter,
  lobbyLimiter,
  socketTicketIpLimiter,
  socketTicketLimiter,
} from "../../middleware/rate-limit.js";
import { playerFromAuthHeader, requirePlayer } from "../../middleware/require-player.js";
import { AppError } from "../../utils/app-error.js";
import {
  createRoom,
  getRoomLobby,
  getRoomResults,
  issueSocketTicket,
  joinRoom,
} from "./rooms.service.js";

export const roomsRouter = Router();

// The :code from the URL, cleaned up. A code that can't exist is simply a room that isn't found.
function parseRoomCode(code: unknown): string {
  const parsed = roomCodeSchema.safeParse(code);
  if (!parsed.success) throw new AppError("roomNotFound");
  return parsed.data;
}

// Create a room and its host. A bad body throws a ZodError, which the error handler turns into 422.
roomsRouter.post("/rooms", createRoomLimiter, async (req, res) => {
  const body = createRoomBodySchema.parse(req.body);
  const reply: SuccessResponse<PlayerSessionData> = { ok: true, data: await createRoom(body) };
  res.status(201).json(reply);
});

// Join a room in its lobby as a new player.
roomsRouter.post("/rooms/:code/join", joinRoomLimiter, async (req, res) => {
  const code = parseRoomCode(req.params.code);
  const body = joinRoomBodySchema.parse(req.body);
  const reply: SuccessResponse<PlayerSessionData> = { ok: true, data: await joinRoom(code, body) };
  res.status(201).json(reply);
});

// Safe lobby details: settings and players, never tokens or scores.
roomsRouter.get("/rooms/:code", lobbyLimiter, async (req, res) => {
  const code = parseRoomCode(req.params.code);
  const reply: SuccessResponse<RoomLobbyData> = { ok: true, data: await getRoomLobby(code) };
  res.json(reply);
});

// A single-use, 60-second ticket for the socket handshake (G13). Called by the Next.js server with the
// player's token; the browser never sees the token. No body.
roomsRouter.post(
  "/rooms/:code/socket-ticket",
  socketTicketIpLimiter,
  requirePlayer,
  socketTicketLimiter,
  async (req, res) => {
    const code = parseRoomCode(req.params.code);
    const reply: SuccessResponse<SocketTicketData> = {
      ok: true,
      data: await issueSocketTicket(code, req.player!),
    };
    res.json(reply);
  },
);

// The final results of a finished game, for its own players only (G17). Without a valid token for
// this room the answer is 404, the same as an unknown room. Same limit as the lobby details.
roomsRouter.get("/rooms/:code/results", lobbyLimiter, async (req, res) => {
  const code = parseRoomCode(req.params.code);
  const player = await playerFromAuthHeader(req.headers.authorization);
  const reply: SuccessResponse<RoomResultsData> = {
    ok: true,
    data: await getRoomResults(code, player),
  };
  res.json(reply);
});
