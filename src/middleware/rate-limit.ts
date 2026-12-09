import { rateLimit } from "express-rate-limit";
import { AppError } from "../utils/app-error.js";

// Per-IP limits (G16). They rely on app.set("trust proxy", 1), so behind Render's proxy each
// player's real IP is counted instead of the proxy's. Every request counts, even failed ones,
// so nobody can guess room codes by trying thousands of them.
function limitPerIp(windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    // Sends RateLimit headers so a client can see how many tries are left and when they reset.
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // Reply in our usual { ok: false, code, message } shape (429 rateLimited).
    handler: (_req, _res, next) => next(new AppError("rateLimited")),
  });
}

const MINUTE = 60_000;

// POST /api/rooms: 10 rooms per hour per IP.
export const createRoomLimiter = limitPerIp(60 * MINUTE, 10);

// POST /api/rooms/:code/join: 30 joins per 10 minutes per IP.
export const joinRoomLimiter = limitPerIp(10 * MINUTE, 30);

// GET /api/rooms/:code: 60 lobby checks per minute per IP. Plenty for a lobby page, too few to guess codes.
export const lobbyLimiter = limitPerIp(MINUTE, 60);
