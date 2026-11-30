import { CAR_SESSION_GAP_MS } from "./carSession.js";

/** What KeepAwake needs of a child process. */
export interface Killable {
  kill(): void;
}

/** `onError` reports an error that arrives after spawn returned (a missing binary). */
export type SpawnFn = (cmd: string, args: string[], onError: (e: Error) => void) => Killable;

const CAFFEINATE = "/usr/bin/caffeinate";

/**
 * Holds a `caffeinate -i` assertion (no idle sleep) while a car session is open. Each touch()
 * replaces the child with a fresh one that lapses by itself after the session gap, so the
 * assertion ends when the session does, even if this process dies without calling stop().
 */
export class KeepAwake {
  private child: Killable | null = null;
  private failed = false;

  private readonly spawn: SpawnFn;
  private readonly log: (msg: string) => void;

  constructor(spawn: SpawnFn, log: (msg: string) => void) {
    this.spawn = spawn;
    this.log = log;
  }

  touch(): void {
    if (this.failed) return;
    this.stop();
    try {
      this.child = this.spawn(CAFFEINATE, ["-i", "-t", String(Math.round(CAR_SESSION_GAP_MS / 1000))], (e) => this.fail(e));
    } catch (e) {
      this.fail(e);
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
