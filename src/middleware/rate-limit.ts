import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { env } from "../config/env.js";
import { AppError } from "../utils/app-error.js";

// Headers the Next.js server adds when it calls this API on a player's behalf.
export const PROXY_SECRET_HEADER = "x-quickdraw-proxy-secret";
export const CLIENT_IP_HEADER = "x-quickdraw-client-ip";

// Compares in constant time, so the secret can't be guessed one character at a time from response times.
function matchesSecret(value: string | undefined, secret: string): boolean {
  if (value === undefined) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The IP to count a request against. Players never call this API directly: the Next.js server does,
// so without help every player would share that server's IP and one counter. When the request carries
// the right secret, use the player IP the Next.js server forwarded. Anyone else gets their own IP
// (req.ip, which trust proxy reads from Render's X-Forwarded-For), and a forged client-IP header is ignored.
export function rateLimitIp(req: Request): string {
  const secret = env.FRONTEND_PROXY_SECRET;
  if (secret && matchesSecret(req.get(PROXY_SECRET_HEADER), secret)) {
    const forwarded = req.get(CLIENT_IP_HEADER)?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  return req.ip ?? "unknown";
}

// Per-IP limits (G16). Every request counts, even failed ones, so nobody can guess room codes
// by trying thousands of them.
function limitPerIp(windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    // ipKeyGenerator groups IPv6 addresses by network, so one device can't dodge the limit by changing address.
    keyGenerator: (req) => ipKeyGenerator(rateLimitIp(req)),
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

// GET /api/categories: 60 per minute per IP (security review, 2026-12-12).
export const categoriesLimiter = limitPerIp(MINUTE, 60);

// POST /api/rooms/:code/socket-ticket, before the token is checked: 60 per minute per IP, so requests
// with bad tokens can't hit the database without limit (security review, 2026-12-12).
export const socketTicketIpLimiter = limitPerIp(MINUTE, 60);

// POST /api/rooms/:code/socket-ticket: 30 tickets per minute per player (generous: every reconnect
// after a Wi-Fi drop needs one). Counted per player, so it goes after requirePlayer.
export const socketTicketLimiter = rateLimit({
  windowMs: MINUTE,
  limit: 30,
  keyGenerator: (req) => `player:${req.player!.id}`,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: (_req, _res, next) => next(new AppError("rateLimited")),
});
