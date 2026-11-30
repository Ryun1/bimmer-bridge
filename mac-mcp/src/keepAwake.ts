import { CAR_SESSION_GAP_MS } from "./carSession.js";

/** What KeepAwake needs of a child process. */
export interface Killable {
  kill(): void;
}

export type SpawnFn = (cmd: string, args: string[]) => Killable;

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
    this.stop();
    try {
      this.child = this.spawn(CAFFEINATE, ["-i", "-t", String(Math.round(CAR_SESSION_GAP_MS / 1000))]);
    } catch (e) {
      if (!this.failed) this.log(`warning: could not run caffeinate; the Mac may sleep during a car session (${e instanceof Error ? e.message : String(e)})`);
      this.failed = true;
    }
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
