import { Router } from "express";
import type { SuccessResponse } from "../../shared/api.js";
import { createRoomBodySchema, type PlayerSessionData } from "../../shared/rooms.js";
import { createRoom } from "./rooms.service.js";

export const roomsRouter = Router();

// Create a room and its host. A bad body throws a ZodError, which the error handler turns into 422.
roomsRouter.post("/rooms", async (req, res) => {
  const body = createRoomBodySchema.parse(req.body);
  const reply: SuccessResponse<PlayerSessionData> = { ok: true, data: await createRoom(body) };
  res.status(201).json(reply);
});
