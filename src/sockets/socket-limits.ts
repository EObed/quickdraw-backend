// Per-socket rate limits (G16). Express rate limits don't see socket events, so each socket gets its
// own token buckets: 10 events a second overall and 2 answers a second. A socket that keeps going
// over is disconnected (decided 2026-12-12: the 10th refusal within 10 seconds).

export const SOCKET_LIMITS = {
  events: { capacity: 10, perSecond: 10 },
  answers: { capacity: 2, perSecond: 2 },
  strikes: 10,
  strikeWindowMs: 10_000,
} as const;

// A bucket holds up to `capacity` tokens and refills at `perSecond`. Each event takes one token; with
// none left the event is refused. Short bursts are fine, a steady flood is not.
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  take(): boolean {
    const now = this.now();
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((now - this.last) / 1000) * this.perSecond,
    );
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// One socket's limits. check() says whether an event may go ahead ("ok"), is refused ("limited"),
// or is the refusal that makes the socket a repeat offender ("offender": disconnect it).
export class SocketLimiter {
  private readonly events: TokenBucket;
  private readonly answers: TokenBucket;
  // When recent refusals happened, oldest first.
  private strikes: number[] = [];

  constructor(private readonly now: () => number = Date.now) {
    this.events = new TokenBucket(
      SOCKET_LIMITS.events.capacity,
      SOCKET_LIMITS.events.perSecond,
      now,
    );
    this.answers = new TokenBucket(
      SOCKET_LIMITS.answers.capacity,
      SOCKET_LIMITS.answers.perSecond,
      now,
    );
  }

  check(event: string): "ok" | "limited" | "offender" {
    // Every event uses the overall bucket; answers also use their own.
    const allowed = this.events.take() && (event !== "answer:submit" || this.answers.take());
    if (allowed) return "ok";

    const now = this.now();
    this.strikes = this.strikes.filter((at) => now - at < SOCKET_LIMITS.strikeWindowMs);
    this.strikes.push(now);
    return this.strikes.length >= SOCKET_LIMITS.strikes ? "offender" : "limited";
  }
}
