import { CAR_SESSION_GAP_MS } from "./carSession.js";

/** What KeepAwake needs of a child process. */
export interface Killable {
  kill(): void;
}

/** `onError` reports an error that arrives after spawn returned (a missing binary). */
export type SpawnFn = (cmd: string, args: string[], onError: (e: Error) => void) => Killable;

/**
 * A program that holds off sleep while it runs and ends by itself after the given seconds, so the
 * hold ends with the session even if this process dies without calling stop().
 */
export interface AwakeCommand {
  cmd: string;
  args: (seconds: number) => string[];
  /** The warning logged once when it cannot be run (the error's message follows in brackets). */
  failure: string;
}

/** The Mac's: `caffeinate -i` stops idle sleep only (not the lid, not a sleep the user asks for). */
export const CAFFEINATE: AwakeCommand = {
  cmd: "/usr/bin/caffeinate",
  args: (s) => ["-i", "-t", String(s)],
  failure: "could not run caffeinate; the Mac may sleep during a car session",
};

/**
 * Linux's (plan 9, decision R3, proposed): a block inhibitor on idle and sleep held by
 * `sleep <s>`. Unlike `caffeinate -i` it may also refuse a suspend the user asks for while it is
 * up (to confirm, below).
 * Not yet run on a Linux machine: both paths, the option names, what `idle:sleep` holds off on a
 * desktop (including whether a suspend the user asks for is refused), and that killing
 * `systemd-inhibit` releases the lock and ends its `sleep` are from memory, to confirm on the Linux
 * machine with `systemd-inhibit --list` while a hold is up, after a respawn and after the server
 * exits (plan 9, task 10).
 */
export const SYSTEMD_INHIBIT: AwakeCommand = {
  cmd: "/usr/bin/systemd-inhibit",
  args: (s) => ["--what=idle:sleep", "--who=bimmer-bridge", "--why=car session", "--mode=block", "/usr/bin/sleep", String(s)],
  failure: "could not run systemd-inhibit; this computer may suspend during a car session",
};

/** The keep-awake command for a platform: caffeinate on macOS, systemd-inhibit on Linux, none elsewhere. */
export function awakeCommandFor(platform: NodeJS.Platform): AwakeCommand | undefined {
  if (platform === "darwin") return CAFFEINATE;
  if (platform === "linux") return SYSTEMD_INHIBIT;
  return undefined;
}

/** What watchAwakeChild needs of a spawned child (a node ChildProcess is one). */
export interface WatchedChild {
  /** True once the server has signalled it (kill()). */
  readonly killed: boolean;
  on(event: "error", listener: (e: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

/**
 * Reports a keep-awake child's failure through onError: a spawn error (a missing binary), or an
 * exit with a non-zero code that the server did not cause (`systemd-inhibit` that cannot reach
 * logind or find its command starts, then exits with an error). A hold that lapses exits 0, and
 * one the server stopped is `killed` or ends by a signal; neither is reported.
 */
export function watchAwakeChild(child: WatchedChild, cmd: string, onError: (e: Error) => void): void {
  child.on("error", onError);
  child.on("exit", (code) => {
    if (code !== null && code !== 0 && !child.killed) onError(new Error(`${cmd} exited with code ${code}`));
  });
}

/** A touch this soon after the last spawn keeps the current child (one spawn per call, not per job). */
export const RESPAWN_MIN_MS = 30_000;

/**
 * Holds a keep-awake command (`caffeinate -i` by default) while a car session is open. A touch()
 * replaces the child with a fresh one that lapses by itself after the session gap, so the
 * hold ends when the session does, even if this process dies without calling stop(). The new
 * child starts before the old one is killed, so the hold never drops in between; a touch
 * within RESPAWN_MIN_MS of the last spawn does nothing (the hold then ends up to that much
 * before the session gap would).
 */
export class KeepAwake {
  private child: Killable | null = null;
  private spawnedAt = 0;
  private failed = false;

  private readonly spawn: SpawnFn;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private readonly command: AwakeCommand;

  constructor(spawn: SpawnFn, log: (msg: string) => void, now: () => number = Date.now, command: AwakeCommand = CAFFEINATE) {
    this.spawn = spawn;
    this.log = log;
    this.now = now;
    this.command = command;
  }

  touch(): void {
    if (this.failed) return;
    const t = this.now();
    if (this.child && t - this.spawnedAt < RESPAWN_MIN_MS) return;
    const old = this.child;
    try {
      this.child = this.spawn(this.command.cmd, this.command.args(Math.round(CAR_SESSION_GAP_MS / 1000)), (e) => this.fail(e));
      this.spawnedAt = t;
    } catch (e) {
      this.fail(e);
      // The old child still holds until it lapses; stop() can still end it.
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
    this.log(`warning: ${this.command.failure} (${e instanceof Error ? e.message : String(e)})`);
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
