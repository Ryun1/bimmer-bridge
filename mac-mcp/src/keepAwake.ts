import { CAR_SESSION_GAP_MS } from "./carSession.js";

/** What KeepAwake needs of a child process. */
export interface Killable {
  kill(): void;
}

/** `onError` reports an error that arrives after spawn returned (a missing binary). */
export type SpawnFn = (cmd: string, args: string[], onError: (e: Error) => void) => Killable;

const CAFFEINATE = "/usr/bin/caffeinate";

/** A touch this soon after the last spawn keeps the current child (one spawn per call, not per job). */
export const RESPAWN_MIN_MS = 30_000;

/**
 * Holds a `caffeinate -i` assertion (no idle sleep) while a car session is open. A touch()
 * replaces the child with a fresh one that lapses by itself after the session gap, so the
 * assertion ends when the session does, even if this process dies without calling stop(). The new
 * child starts before the old one is killed, so the assertion never drops in between; a touch
 * within RESPAWN_MIN_MS of the last spawn does nothing (the assertion then ends up to that much
 * before the session gap would).
 */
export class KeepAwake {
  private child: Killable | null = null;
  private spawnedAt = 0;
  private failed = false;

  private readonly spawn: SpawnFn;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;

  constructor(spawn: SpawnFn, log: (msg: string) => void, now: () => number = Date.now) {
    this.spawn = spawn;
    this.log = log;
    this.now = now;
  }

  touch(): void {
    if (this.failed) return;
    const t = this.now();
    if (this.child && t - this.spawnedAt < RESPAWN_MIN_MS) return;
    const old = this.child;
    try {
      this.child = this.spawn(CAFFEINATE, ["-i", "-t", String(Math.round(CAR_SESSION_GAP_MS / 1000))], (e) => this.fail(e));
      this.spawnedAt = t;
    } catch (e) {
      this.fail(e);
      // The old child still holds the assertion until it lapses; stop() can still end it.
      this.child = old;
      return;
    }
    try {
      old?.kill();
    } catch {
      // already gone
    }
  }

  /** Logs once; after a failure touch() does nothing. */
  private fail(e: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.child = null;
    this.log(`warning: could not run caffeinate; the Mac may sleep during a car session (${e instanceof Error ? e.message : String(e)})`);
  }

  stop(): void {
    const c = this.child;
    this.child = null;
    try {
      c?.kill();
    } catch {
      // already gone
    }
  }
}
