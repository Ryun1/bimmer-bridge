import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, promises as fsp } from "node:fs";
import { BridgeError, cleanText } from "../errors.js";
import { judgeLine, type ObdPolicy } from "./policy.js";
import { lineRefused, type Port } from "./port.js";

/**
 * The reader's `Port` over the `obd-ble` helper (Bluetooth LE; contract in the design,
 * docs/history/specs/2026-12-20-obd-ble-helper-design.md §5.1): the helper's stdin and stdout
 * are the byte link, its stderr is one JSON event per line, its exit code says why it ended.
 * `write` runs `judgeLine` first, last thing before a byte leaves this process, as `SppPort` does.
 */
export interface OpenBleOptions {
  helperPath: string;
  name: string;
  service: string;
  /** Passed to the helper as --timeout-ms. Default 20 000. */
  scanTimeoutMs?: number;
  /** How long past scanTimeoutMs to wait for `ready` before killing the helper. Default 3000. */
  readyMarginMs?: number;
  /** After close(): SIGTERM if the helper has not exited by then. Default 2000. */
  killAfterMs?: number;
  /** Test seam: extra environment for the helper. */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SCAN_TIMEOUT_MS = 20_000;
const DEFAULT_READY_MARGIN_MS = 3000;
const DEFAULT_KILL_AFTER_MS = 2000;
/** A stderr line longer than this (bytes) is skipped whole. */
const MAX_EVENT_LINE = 4096;
/** Helper text in a message or close reason is cut to this. */
const MAX_HELPER_TEXT = 200;

function unavailable(name: string, why: string): BridgeError {
  return new BridgeError("obd_reader_unavailable", `The OBD reader "${cleanText(name, 40)}" (Bluetooth LE) cannot be used: ${why}`);
}

function notThere(path: string): string {
  return `the helper ${cleanText(path, 200)} is not there. Build it (from a source checkout: scripts/update-mac.sh).`;
}

/** 20000 → "20", 1500 → "1.5". */
function secs(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/**
 * Starts the helper and resolves once it reports `ready`. Every failure is
 * `[obd_reader_unavailable]`, its text chosen by the helper's exit code. A helper that has not
 * reported `ready` within scanTimeoutMs + readyMarginMs is stopped (stdin ended, SIGTERM, then
 * SIGKILL after killAfterMs).
 */
export async function openBlePort(policy: ObdPolicy, opts: OpenBleOptions): Promise<Port> {
  try {
    await fsp.access(opts.helperPath, constants.X_OK);
  } catch {
    throw unavailable(opts.name, notThere(opts.helperPath));
  }
  const scanTimeoutMs = opts.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  const child = spawn(opts.helperPath, ["--name", opts.name, "--service", opts.service, "--timeout-ms", String(scanTimeoutMs)], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...opts.env },
  });
  const port = new BlePort(child, policy, opts, scanTimeoutMs);
  try {
    await port.opened;
  } catch (e) {
    // The helper is being stopped: the open fails once it has gone, so a next open never meets it.
    await port.released;
    throw e;
  }
  return port;
}

class BlePort implements Port {
  /** Resolves on `ready`; rejects once, with the open's error. */
  readonly opened: Promise<void>;
  /** Resolves once the helper process has exited (or could not be started). */
  readonly released: Promise<void>;
  private resolveReleased!: () => void;
  private state: "opening" | "open" | "closed" = "opening";
  private closeWhy = "";
  private exited = false;
  /** The helper's stdin failed (it has gone): nothing more can be written. */
  private stdinBroken = false;
  /** The `reason` of the helper's last `end` event. */
  private endReason: string | null = null;
  private readonly dataCbs: ((chunk: Buffer) => void)[] = [];
  private readonly closeCbs: ((why: string) => void)[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private resolveOpen!: () => void;
  private rejectOpen!: (e: BridgeError) => void;
  private stopping = false;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly policy: ObdPolicy;
  private readonly opts: OpenBleOptions;
  private readonly scanTimeoutMs: number;
  private readonly killAfterMs: number;

  constructor(child: ChildProcessWithoutNullStreams, policy: ObdPolicy, opts: OpenBleOptions, scanTimeoutMs: number) {
    this.child = child;
    this.policy = policy;
    this.opts = opts;
    this.scanTimeoutMs = scanTimeoutMs;
    this.killAfterMs = opts.killAfterMs ?? DEFAULT_KILL_AFTER_MS;
    this.opened = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    this.released = new Promise<void>((resolve) => {
      this.resolveReleased = resolve;
    });

    child.on("error", (e: NodeJS.ErrnoException) => this.onChildError(e));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => this.onExit(code, signal));
    // The process is gone at `exit`; `close` (after its streams) also covers a helper that never started.
    child.on("exit", () => this.resolveReleased());
    child.stdin.on("error", () => this.onStdinError());
    child.stdout.on("error", () => {
      // Its end shows as the child's close.
    });
    child.stderr.on("error", () => {
      // As stdout.
    });
    child.stdout.on("data", (c: Buffer) => {
      if (this.state !== "open") return;
      for (const cb of this.dataCbs) cb(c);
    });
    this.readEvents();

    const readyWithin = scanTimeoutMs + (opts.readyMarginMs ?? DEFAULT_READY_MARGIN_MS);
    this.timers.push(
      setTimeout(() => {
        if (this.state !== "opening") return;
        this.failOpen(`no answer from the helper within ${secs(readyWithin)} s.`);
        this.stop(true);
      }, readyWithin),
    );
  }

  write(line: string): void {
    const v = judgeLine(this.policy, line);
    if (!v.allowed) throw lineRefused(line, v.reason);
    if (this.state !== "open" || this.stdinBroken || !this.child.stdin.writable) throw this.fail("the link is closed.");
    this.child.stdin.write(`${line}\r`, "latin1");
  }

  onData(cb: (chunk: Buffer) => void): void {
    this.dataCbs.push(cb);
  }

  onClose(cb: (why: string) => void): void {
    if (this.state === "closed") {
      const why = this.closeWhy;
      queueMicrotask(() => cb(why));
      return;
    }
    this.closeCbs.push(cb);
  }

  close(): void {
    if (this.state === "closed") return;
    this.stop(false);
    this.finish("closed");
  }

  private fail(why: string): BridgeError {
    return unavailable(this.opts.name, why);
  }

  /** stderr: one JSON event per line; a line over MAX_EVENT_LINE bytes (newline not counted) is skipped whole. */
  private readEvents(): void {
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skipping = false;
    this.child.stderr.on("data", (chunk: Buffer) => {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl < 0) {
          if (!skipping && start < chunk.length) {
            pending.push(chunk.subarray(start));
            pendingBytes += chunk.length - start;
            if (pendingBytes > MAX_EVENT_LINE) {
              pending = [];
              pendingBytes = 0;
              skipping = true;
            }
          }
          return;
        }
        if (!skipping && pendingBytes + (nl - start) <= MAX_EVENT_LINE) {
          pending.push(chunk.subarray(start, nl));
          this.onEventLine(Buffer.concat(pending).toString("utf8"));
        }
        pending = [];
        pendingBytes = 0;
        skipping = false;
        start = nl + 1;
      }
    });
    // A last line without its newline still counts (stderr ends before the child's close).
    this.child.stderr.on("end", () => {
      if (!skipping && pendingBytes > 0) this.onEventLine(Buffer.concat(pending).toString("utf8"));
      pending = [];
      pendingBytes = 0;
    });
  }

  private onEventLine(line: string): void {
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev === null || typeof ev !== "object" || Array.isArray(ev)) return;
    const o = ev as Record<string, unknown>;
    if (typeof o.event !== "string") return;
    if (o.event === "ready" && this.state === "opening") {
      this.state = "open";
      this.resolveOpen();
    } else if (o.event === "end" && typeof o.reason === "string") {
      this.endReason = o.reason;
    }
  }

  private onChildError(e: NodeJS.ErrnoException): void {
    if (this.state === "opening") {
      this.failOpen(e.code === "ENOENT" || e.code === "EACCES" ? notThere(this.opts.helperPath) : `the helper could not be started (${cleanText(e.message, MAX_HELPER_TEXT)}).`);
    }
    // After the open, a failed kill or a broken pipe: the child's close (or the kill timers) ends it.
    this.stop(true);
  }

  private onStdinError(): void {
    // EPIPE and the like: the helper has gone or closed its input. Its exit gives the reason.
    this.stdinBroken = true;
    if (this.state !== "closed") this.stop(true);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    this.resolveReleased();
    for (const t of this.timers.splice(0)) clearTimeout(t);
    const reason = this.endReason === null ? null : cleanText(this.endReason, MAX_HELPER_TEXT);
    const ended = reason ?? (code !== null ? `the helper ended (exit ${code})` : `the helper ended (signal ${signal ?? "unknown"})`);
    if (this.state === "opening") {
      switch (code) {
        case 2:
          this.failOpen(
            `it was not found within ${secs(this.scanTimeoutMs)} s. Is it plugged in and lit? It takes one connection at a time: close the phone's OBD app or turn the phone's Bluetooth off.`,
          );
          break;
        case 3:
          this.failOpen("Bluetooth is not allowed for the app that started the bridge. Allow it in System Settings > Privacy & Security > Bluetooth.");
          break;
        case 4:
          this.failOpen("Bluetooth is off on this Mac. Turn it on.");
          break;
        case 5:
          this.failOpen(`its Bluetooth LE side is not the expected kind${reason ? `: ${reason}` : "."}`);
          break;
        case 64:
          // A helper of another contract: it refused the arguments (its usage error, when it gave one as an event, is the reason).
          this.failOpen(
            `the helper ${cleanText(this.opts.helperPath, 200)} does not accept the bridge's arguments. Rebuild it (from a source checkout: scripts/update-mac.sh).${reason ? ` It said: ${reason}` : ""}`,
          );
          break;
        default:
          this.failOpen(ended);
      }
      return;
    }
    this.finish(ended);
  }

  private failOpen(why: string): void {
    if (this.state !== "opening") return;
    this.state = "closed";
    this.closeWhy = why;
    this.rejectOpen(this.fail(why));
  }

  /**
   * Asks the helper to go: ends its stdin, sends SIGTERM (at once when `now`, else after
   * killAfterMs), then SIGKILL killAfterMs after that. Timers are cleared when it exits.
   */
  private stop(now: boolean): void {
    if (this.stopping || this.exited) return;
    this.stopping = true;
    try {
      this.child.stdin.end();
    } catch {
      // Already gone.
    }
    const signal = (s: NodeJS.Signals) => {
      if (this.exited) return;
      try {
        this.child.kill(s);
      } catch {
        // It may have exited in between.
      }
    };
    const termAfter = now ? 0 : this.killAfterMs;
    this.timers.push(setTimeout(() => signal("SIGTERM"), termAfter));
    this.timers.push(setTimeout(() => signal("SIGKILL"), termAfter + this.killAfterMs));
  }

  private finish(why: string): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.closeWhy = why;
    this.stop(true);
    for (const cb of this.closeCbs.splice(0)) cb(why);
  }
}
