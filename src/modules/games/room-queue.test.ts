import { describe, expect, it } from "vitest";
import { RoomQueue } from "./room-queue.js";

// A promise the test resolves by hand, to hold a task "in the middle of an await".
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("RoomQueue", () => {
  it("runs one room's tasks one at a time, in order", async () => {
    const queue = new RoomQueue();
    const log: string[] = [];
    const firstCanFinish = deferred();

    const first = queue.run("room-1", async () => {
      log.push("first starts");
      await firstCanFinish.promise;
      log.push("first ends");
    });
    const second = queue.run("room-1", () => {
      log.push("second runs");
    });

    // Let any ready work run: the second task must still be waiting for the first.
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(["first starts"]);

    firstCanFinish.resolve();
    await Promise.all([first, second]);
    expect(log).toEqual(["first starts", "first ends", "second runs"]);
  });

  it("lets different rooms run at the same time", async () => {
    const queue = new RoomQueue();
    const log: string[] = [];
    const roomOneCanFinish = deferred();

    const one = queue.run("room-1", async () => {
      await roomOneCanFinish.promise;
      log.push("room-1");
    });
    const two = queue.run("room-2", () => {
      log.push("room-2");
    });

    await two;
    // room-2 didn't wait for room-1.
    expect(log).toEqual(["room-2"]);
    roomOneCanFinish.resolve();
    await one;
    expect(log).toEqual(["room-2", "room-1"]);
  });

  it("returns each task's result", async () => {
    const queue = new RoomQueue();
    await expect(queue.run("room-1", () => 42)).resolves.toBe(42);
    await expect(queue.run("room-1", async () => "done")).resolves.toBe("done");
  });

  it("rejects a failed task's own promise, but still runs the next task", async () => {
    const queue = new RoomQueue();
    const failed = queue.run("room-1", () => {
      throw new Error("boom");
    });
    const next = queue.run("room-1", () => "still runs");

    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("still runs");
  });

  it("forgets a room once its queue is empty", async () => {
    const queue = new RoomQueue();
    const task = queue.run("room-1", () => undefined);
    expect(queue.busyRooms).toBe(1);

    await task;
    // The clean-up runs just after the task settles.
    await Promise.resolve();
    await Promise.resolve();
    expect(queue.busyRooms).toBe(0);
  });

  describe("two correct answers at the same moment (G8)", () => {
    // A room where the first answer to "claim" the question wins. The await stands in for the
    // database save each action will do in Phase 4, which is where another action can slip in.
    function makeRoom() {
      const room = { questionOpen: true, winners: [] as string[] };
      const claim = async (player: string) => {
        if (!room.questionOpen) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
        room.questionOpen = false;
        room.winners.push(player);
      };
      return { room, claim };
    }

    it("gives two winners without the queue", async () => {
      const { room, claim } = makeRoom();
      await Promise.all([claim("Ama"), claim("Kofi")]);
      expect(room.winners).toEqual(["Ama", "Kofi"]);
    });

    it("gives exactly one winner with the queue", async () => {
      const { room, claim } = makeRoom();
      const queue = new RoomQueue();
      await Promise.all([
        queue.run("room-1", () => claim("Ama")),
        queue.run("room-1", () => claim("Kofi")),
      ]);
      expect(room.winners).toEqual(["Ama"]);
    });
  });
});

describe("RoomQueue.idle", () => {
  it("waits for every room's tasks, including ones added while waiting", async () => {
    const queue = new RoomQueue();
    const done: string[] = [];
    void queue.run("a", async () => {
      await Promise.resolve();
      done.push("a1");
      // Added while idle() is already waiting.
      void queue.run("b", async () => {
        await Promise.resolve();
        done.push("b1");
      });
    });

    await queue.idle();

    expect(done).toEqual(["a1", "b1"]);
    expect(queue.busyRooms).toBe(0);
  });

  it("resolves straight away when nothing is queued, even after a task failed", async () => {
    const queue = new RoomQueue();
    await queue.run("a", () => Promise.reject(new Error("boom"))).catch(() => undefined);
    await expect(queue.idle()).resolves.toBeUndefined();
  });
});
