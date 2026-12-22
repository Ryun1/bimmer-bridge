interface Timer {
  at: number;
  n: number;
  f: () => void;
}

/**
 * A clock that jumps to the next timer: hours of timeouts run in no time. Its `setTimeout` and
 * `clearTimeout` stand in for the global ones (vitest's fake timers wait a real millisecond per
 * step, too long for the hundreds of thousands of steps of a fuzz run).
 */
export class VirtualTime {
  now = 0;
  private n = 0;
  private timers = new Map<number, Timer>();

  readonly setTimeout = (f: () => void, ms = 0): number => {
    const n = ++this.n;
    this.timers.set(n, { at: this.now + Math.max(0, ms), n, f });
    return n;
  };

  readonly clearTimeout = (n: number | undefined): void => {
    if (n !== undefined) this.timers.delete(n);
  };

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => this.setTimeout(resolve, ms));
  }

  /** Runs timers until `p` settles; its value, or null when it rejected. */
  async run<T>(p: Promise<T>): Promise<T | null> {
    let out: { v: T | null } | null = null;
    p.then(
      (v) => (out = { v }),
      () => (out = { v: null }),
    );
    for (;;) {
      // A macrotask: every promise that can go on has gone on.
      await new Promise((resolve) => setImmediate(resolve));
      if (out !== null) return (out as { v: T | null }).v;
      let next: Timer | null = null;
      for (const t of this.timers.values()) if (next === null || t.at < next.at || (t.at === next.at && t.n < next.n)) next = t;
      if (next === null) throw new Error("nothing left to wait for");
      this.timers.delete(next.n);
      this.now = next.at;
      next.f();
    }
  }

  /** Drops what is still to come: the next run starts clean. */
  clear(): void {
    this.timers.clear();
  }
}
