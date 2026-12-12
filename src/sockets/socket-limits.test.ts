import { describe, expect, it } from "vitest";
import { SOCKET_LIMITS, SocketLimiter, TokenBucket } from "./socket-limits.js";

// A clock the test moves by hand.
function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("TokenBucket", () => {
  it("allows a burst up to its capacity, then refuses", () => {
    const time = clock();
    const bucket = new TokenBucket(10, 10, time.now);
    for (let i = 0; i < 10; i++) expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });

  it("refills at its rate, but never beyond its capacity", () => {
    const time = clock();
    const bucket = new TokenBucket(10, 10, time.now);
    for (let i = 0; i < 10; i++) bucket.take();

    // Half a second at 10 a second: 5 tokens.
    time.advance(500);
    for (let i = 0; i < 5; i++) expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);

    // A long wait still only fills it to 10.
    time.advance(60_000);
    for (let i = 0; i < 10; i++) expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });
});

describe("SocketLimiter", () => {
  it("allows 2 answers a second, while other events still have room", () => {
    const time = clock();
    const limiter = new SocketLimiter(time.now);

    expect(limiter.check("answer:submit")).toBe("ok");
    expect(limiter.check("answer:submit")).toBe("ok");
    expect(limiter.check("answer:submit")).toBe("limited");
    expect(limiter.check("room:join")).toBe("ok");

    time.advance(500);
    expect(limiter.check("answer:submit")).toBe("ok");
  });

  it("allows 10 events a second of any kind", () => {
    const limiter = new SocketLimiter(clock().now);
    for (let i = 0; i < 10; i++) expect(limiter.check("room:join")).toBe("ok");
    expect(limiter.check("game:start")).toBe("limited");
  });

  it("calls the 10th refusal within 10 seconds a repeat offender", () => {
    const time = clock();
    const limiter = new SocketLimiter(time.now);
    for (let i = 0; i < 10; i++) limiter.check("room:join");

    for (let i = 1; i < SOCKET_LIMITS.strikes; i++) {
      expect(limiter.check("room:join")).toBe("limited");
    }
    expect(limiter.check("room:join")).toBe("offender");
  });

  it("forgets refusals older than 10 seconds", () => {
    const time = clock();
    const limiter = new SocketLimiter(time.now);
    // 9 refusals now (the 3rd to 11th answers in one burst).
    for (let i = 0; i < 11; i++) limiter.check("answer:submit");

    // 10 seconds later they no longer count: one more refusal is just "limited".
    time.advance(SOCKET_LIMITS.strikeWindowMs);
    limiter.check("answer:submit");
    limiter.check("answer:submit");
    expect(limiter.check("answer:submit")).toBe("limited");
  });
});
