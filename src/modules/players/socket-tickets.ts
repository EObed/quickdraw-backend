// Socket tickets (G13, frontend change request "QuickDraw Backend - Socket Ticket"). The browser can't
// read the player's token (it lives in an httpOnly cookie on the frontend's site), so before every
// socket connect the Next.js server swaps the token for a ticket: random, single use, for one player
// and room, and only good for 60 seconds. A stolen ticket is almost always already used or expired.
// Never log a raw ticket.

import { randomBytes } from "node:crypto";
import { hashGuestToken } from "./player-token.js";

export const TICKET_LIFETIME_MS = 60_000;
// How often expired tickets that were never used are thrown away.
export const TICKET_SWEEP_MS = 60_000;

export type TicketOwner = { playerId: string; roomCode: string };

export class SocketTicketStore {
  // Kept by hash only, never the raw ticket, like tokens in the database. In memory is enough for one
  // backend instance; more than one would need Redis or the database.
  private readonly tickets = new Map<string, TicketOwner & { expiresAt: number }>();
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  // A new ticket for a player. A player may hold several at once (one per reconnect attempt).
  issue(owner: TicketOwner): { ticket: string; expiresAt: number } {
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + TICKET_LIFETIME_MS;
    // The same HMAC as guest tokens.
    this.tickets.set(hashGuestToken(ticket), { ...owner, expiresAt });
    return { ticket, expiresAt };
  }

  // Swaps a ticket for the player and room it was made for, or null if it is unknown, used or
  // expired. It is deleted before anything else, so two handshakes racing with one ticket can't both
  // get through.
  redeem(ticket: string): TicketOwner | null {
    const hash = hashGuestToken(ticket);
    const entry = this.tickets.get(hash);
    this.tickets.delete(hash);
    if (!entry || this.now() >= entry.expiresAt) return null;
    return { playerId: entry.playerId, roomCode: entry.roomCode };
  }

  // Throws away expired tickets that were never used.
  sweep(): void {
    const now = this.now();
    for (const [hash, entry] of this.tickets) {
      if (now >= entry.expiresAt) this.tickets.delete(hash);
    }
  }

  // Sweeps every TICKET_SWEEP_MS until stop().
  startSweeping(): void {
    this.sweepTimer = setInterval(() => this.sweep(), TICKET_SWEEP_MS);
    // A sweep alone shouldn't keep the process (or a test run) alive.
    this.sweepTimer.unref();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  // How many tickets are waiting. For tests and monitoring.
  get size(): number {
    return this.tickets.size;
  }
}

// The one store the REST route and the socket handshake share.
export const socketTickets = new SocketTicketStore();
