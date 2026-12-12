import { createHmac, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";

// Guest tokens (G14). The player keeps the raw token; the database keeps only its hash.
// Never log a raw token.

// The hash stored in GamePlayer.tokenHash. The secret means a leaked database alone can't be used to check tokens.
export function hashGuestToken(token: string): string {
  return createHmac("sha256", env.GUEST_TOKEN_SECRET).update(token).digest("base64url");
}

// A new random token for a player who creates or joins a room, plus the hash to store.
export function createGuestToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashGuestToken(token) };
}
