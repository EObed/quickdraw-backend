// A per-room serial queue (G8). Node runs one piece of JavaScript at a time, but every `await` lets
// other code run in between, so two async actions for the same room could interleave (for example,
// both answers read "question still open" before either saves its win). Each room's tasks are
// chained one after another: a task starts only when the previous task for that room has finished.
// Different rooms never wait for each other.

export class RoomQueue {
  // The end of each room's chain. It never rejects, so one failed task can't block the next.
  private readonly tails = new Map<string, Promise<void>>();

  // Runs `task` after every task already queued for this room. Resolves or rejects with its result.
  run<T>(roomId: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(roomId) ?? Promise.resolve();
    const result = previous.then(task);

    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(roomId, tail);
    // Forget the room once its queue is empty, so finished rooms don't pile up in memory.
    void tail.then(() => {
      if (this.tails.get(roomId) === tail) this.tails.delete(roomId);
    });

    return result;
  }

  // Resolves once no room has a task queued or running, including tasks added while waiting.
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all(this.tails.values());
  }

  // How many rooms have tasks queued or running. For tests and monitoring.
  get busyRooms(): number {
    return this.tails.size;
  }
}
