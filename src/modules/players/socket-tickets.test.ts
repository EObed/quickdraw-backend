import { afterEach, describe, expect, it, vi } from "vitest";
import { SocketTicketStore, TICKET_LIFETIME_MS, TICKET_SWEEP_MS } from "./socket-tickets.js";

const AMA = { playerId: "player-ama", roomCode: "K7QX2M" };
const START = 1_000_000;

// A store whose clock the test moves by hand.
function storeAt(start = START) {
  let now = start;
  const store = new SocketTicketStore(() => now);
  return { store, setNow: (time: number) => (now = time) };
}

describe("SocketTicketStore", () => {
  afterEach(() => vi.useRealTimers());

  it("issues a random 32-byte base64url ticket that lasts 60 seconds", () => {
    const { store } = storeAt();
    const first = store.issue(AMA);
    const second = store.issue(AMA);

    expect(first.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.ticket).not.toBe(second.ticket);
    expect(first.expiresAt).toBe(START + TICKET_LIFETIME_MS);
  });

  it("swaps a ticket for the player and room it was made for, once only", () => {
    const { store } = storeAt();
    const { ticket } = store.issue(AMA);

    expect(store.redeem(ticket)).toEqual(AMA);
    expect(store.redeem(ticket)).toBeNull();
    expect(store.size).toBe(0);
  });

  it("refuses an unknown ticket", () => {
    const { store } = storeAt();
    store.issue(AMA);
    expect(store.redeem("not-a-ticket")).toBeNull();
  });

  it("refuses a ticket 60 seconds old, and deletes it", () => {
    const { store, setNow } = storeAt();
    const almost = store.issue(AMA);
    const expired = store.issue(AMA);

    setNow(START + TICKET_LIFETIME_MS - 1);
    expect(store.redeem(almost.ticket)).toEqual(AMA);
    setNow(START + TICKET_LIFETIME_MS);
    expect(store.redeem(expired.ticket)).toBeNull();
    expect(store.size).toBe(0);
  });

  it("lets a player hold several tickets, each used and expiring on its own", () => {
    const { store, setNow } = storeAt();
    const first = store.issue(AMA);
    setNow(START + 30_000);
    const second = store.issue(AMA);

    setNow(START + TICKET_LIFETIME_MS);
    expect(store.redeem(first.ticket)).toBeNull();
    expect(store.redeem(second.ticket)).toEqual(AMA);
  });

  it("keeps only a hash, never the raw ticket", () => {
    const { store } = storeAt();
    const { ticket } = store.issue(AMA);
    // Look inside the private map: nothing in it may contain the ticket.
    const inside = JSON.stringify([
      ...(store as unknown as { tickets: Map<string, unknown> }).tickets,
    ]);
    expect(inside).not.toContain(ticket);
  });

  it("sweeps away expired tickets every minute and keeps fresh ones", () => {
    vi.useFakeTimers({ now: START });
    const store = new SocketTicketStore();
    store.startSweeping();
    store.issue(AMA);
    vi.advanceTimersByTime(30_000);
    const fresh = store.issue(AMA);

    // The sweep at 60 s: the first ticket has just expired; the second lasts until 90 s.
    vi.advanceTimersByTime(30_000);
    expect(store.size).toBe(1);
    expect(store.redeem(fresh.ticket)).toEqual(AMA);

    store.issue(AMA);
    store.stop();
    vi.advanceTimersByTime(TICKET_SWEEP_MS * 5);
    // Stopped: nothing is swept any more.
    expect(store.size).toBe(1);
  });
});
