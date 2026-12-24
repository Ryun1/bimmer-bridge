import { BridgeError, cleanText } from "../errors.js";
import { currentValue } from "./decode.js";
import { pidByKey, type PidDef } from "./pids.js";
import { buildRequest, type ObdPolicy } from "./policy.js";
import { ENGINE_MODULE, sourceHex } from "./reply.js";
import { WeightedScheduler } from "./scheduler.js";
import { UnsentError, type ElmSession } from "./session.js";
import type { SessionLine, SessionWriter } from "./sessionFile.js";

/**
 * The OBD logger: polls service-01 PIDs one at a time in the weighted scheduler's order and appends
 * each reading to a session file (spike §2 and §3, docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md).
 * - A sample's `t` is the wall clock at the middle of the request, `lat` its round trip, `m`
 *   monotonic ms since the start. `ATRV` is sampled every `voltsEverySec` as pid `ATRV`.
 * - A reply is a sample only if a frame's data starts `41 <pid>` with the PID's bytes; anything
 *   else is an `error` line (`mismatch`, `no_data`, a status, `timeout`; `reader_busy` for a PID that
 *   was not asked, the reader still being on an earlier line). When several modules answer it is the engine's; a value only another module gave carries that module as `src`.
 * - The link is lost when a write or the port fails, or when the session says it is (`ElmSession.lost`): a `gap` line,
 *   then a new session through `deps.session()` with 1/2/4/8 s backoff (capped at 8); the gap
 *   line is written when the link is back (or the log ends), with `lastError` when an open failed.
 * - A reader that restarted by itself and was set up again on the same link (session.ts) is a `gap` `reader restarted`.
 * - A Mac that slept is a `gap` `mac slept`, on either kind of monotonic clock. One that stops in
 *   sleep: the wall clock jumps more than 5 s beyond it. One that runs on (Node's on a Mac): a loop
 *   turn takes over 5 s longer than its lines' timeouts allow; one-shots, which have no such limit, do not count.
 * - Engine off: RPM 0 (read with every `ATRV` when the weights have no RPM), or no answer from the car (no data, bus errors, timeouts, no link) for
 *   `engineOffStopMs` → `end` `engine off`; with volts below `warnBelowVolts` for `lowVoltStopMs`
 *   while the engine is off → `end` `engine off, low voltage`.
 * Lines are built from numbers by `buildRequest` and judged again by the port's gate.
 */

export interface LoggerClock {
  now(): Date;
  /** Monotonic ms (performance.now() in production). */
  mono(): number;
}

/**
 * Watches what the logger writes (the live dashboard). It is told after the fact and cannot change
 * the log: a throw from it is swallowed, so a logger with an observer behaves as one without.
 */
export interface LoggerObserver {
  /** Every line the logger appends to the session file, after it is written; the `end` line also when it could not be. */
  line(l: SessionLine): void;
  /** The link to the reader: false when it is lost (a reconnect begins), true when a new session is open. */
  link(up: boolean, reason?: string): void;
}

export interface LoggerDeps {
  /** Opens the reader and runs `init()`: for every reconnect, and at the start when `run` was given no session. */
  session: () => Promise<ElmSession>;
  writer: SessionWriter;
  clock: LoggerClock;
  sleep(ms: number): Promise<void>;
  /** The reader's line policy (policy/obd.json) the requests are built against. */
  policy: ObdPolicy;
  /** Told of each line written and each link change; see `LoggerObserver`. */
  observer?: LoggerObserver | undefined;
}

export interface LoggerOptions {
  /** PID key (or hex) → scheduler weight. */
  weights: Record<string, number>;
  maxDurationMs?: number;
  /** Default 10. */
  voltsEverySec?: number;
  /** Default 600 000 (10 min). */
  engineOffStopMs?: number;
  /** Default 120 000 (2 min). */
  lowVoltStopMs?: number;
  /** No low-voltage stop when unset. */
  warnBelowVolts?: number;
}

export interface LoggerStatus {
  running: boolean;
  startedAt: string;
  elapsedMs: number;
  samples: number;
  gaps: number;
  /** Samples per second since the start, by the file's pid (`0C`, `ATRV`). */
  ratePerPid: Record<string, number>;
  /** The engine's last value when it has given one, else that of the first other module that did (`src`). */
  last: Record<string, { v: number; t: string; src?: string }>;
}

interface PidRequest {
  def: PidDef;
  hex: string;
  line: string;
}

interface OneShot {
  fn: (s: ElmSession) => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/** The engine-off rule's default: a log ends after this long with the engine off. */
export const DEFAULT_ENGINE_OFF_STOP_MS = 600_000;

const SLEEP_JUMP_MS = 5000;
/** The most lines one loop turn sends (one-shots aside): `ATRV`, then RPM when it is not in the weights. */
const LINES_PER_TURN = 2;
const BACKOFF_CAP_MS = 8000;
/** The longest `lastError` on a gap line. */
const LAST_ERROR_MAX = 160;

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
/** A service-01 request for a PID key or hex, built from numbers by `buildRequest`. */
function pidRequest(policy: ObdPolicy, key: string): PidRequest {
  const def = pidByKey(key);
  if (!def) throw new BridgeError("invalid_arguments", `Unknown OBD PID "${cleanText(key, 40)}": use a key from the PID table (rpm, coolant, …).`);
  const built = buildRequest(policy, { service: 0x01, pid: def.pid });
  if ("refused" in built) {
    throw new BridgeError("obd_line_refused", `The OBD policy refuses service 01 PID ${hex2(def.pid)} (${built.refused}); nothing was sent.`);
  }
  return { def, hex: hex2(def.pid), line: built.line };
}

/** `stop`'s reason for `obd_log_stop`. */
export const STOPPED_BY_USER = "stopped by the user";
export const DURATION_REACHED = "duration reached";
/** The ends that leave the reader open for the next call. Any other (engine off, an error, the recorder's own end) closes it, so that the car can sleep. */
const KEEPS_READER: ReadonlySet<string> = new Set([STOPPED_BY_USER, DURATION_REACHED]);

/**
 * A one-shot the logger could not run because the log has ended (or ended before the one-shot's
 * turn): the daemon runs it on its own session instead. Not a reason to refuse the read.
 */
export class LogEndedError extends BridgeError {
  constructor(message: string) {
    super("obd_reader_unavailable", message);
  }
}

const reconnecting = () =>
  new BridgeError("obd_reader_unavailable", "The OBD log is reconnecting to the reader, so this read could not run. Ask again shortly.");

const codeOf = (e: unknown) => (e instanceof BridgeError ? e.code : e instanceof Error ? e.message : String(e));
/** Why a log failed: a system error by its code alone, since its message can hold a file's path and the live page shows the reason. */
const failureOf = (e: unknown) => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : codeOf(e);
};

export class Logger {
  private readonly deps: LoggerDeps;
  private readonly scheduler: WeightedScheduler;
  private readonly requests = new Map<string, PidRequest>();
  /** `010C` read with every `ATRV` when RPM is not in the weights, so the engine-off rules work with any preset. */
  private readonly rpmWatch: PidRequest | null;
  private readonly voltsEveryMs: number;
  private readonly engineOffStopMs: number;
  private readonly lowVoltStopMs: number;
  private readonly maxDurationMs: number | undefined;
  private readonly warnBelowVolts: number | undefined;

  private session: ElmSession | null = null;
  private started = false;
  private running = false;
  private finished = false;
  private startWall = 0;
  private startMono = 0;
  /** The monotonic clock when the log ended (null while it runs): status() measures to it, not to now. */
  private endMono: number | null = null;
  private samples = 0;
  private gaps = 0;
  private readonly counts = new Map<string, number>();
  private readonly last = new Map<string, { v: number; t: string; src?: string }>();
  /** Monotonic ms since RPM read 0 (null: running or unknown). */
  private rpmZeroSince: number | null = null;
  /** Monotonic ms since the car last answered a PID (null: it answers). */
  private quietSince: number | null = null;
  /** Monotonic ms since the voltage first read below `warnBelowVolts`. */
  private lowSince: number | null = null;
  /** Both clocks when `noteSleep` last looked. */
  private seenWall = 0;
  private seenMono = 0;
  /** Both clocks at the start of the send (or one-shot) under way, or when the reader was set up again in it. */
  private asked = { wall: 0, mono: 0 };
  /** Both clocks at the first send since the reader last answered in step (null: it does): where the gap of a restart starts, if that is what it was. */
  private troubled: { wall: number; mono: number } | null = null;
  /** The reader restarted and was set up again: the time from the first send that met it. */
  private restarted: { from: { wall: number; mono: number }; to: { wall: number; mono: number } } | null = null;
  private stopReason: string | null = null;
  private wakeStop: () => void = () => {};
  private readonly stopped: Promise<void>;
  private oneShots: OneShot[] = [];

  constructor(deps: LoggerDeps, opts: LoggerOptions) {
    this.deps = deps;
    this.voltsEveryMs = (opts.voltsEverySec ?? 10) * 1000;
    this.engineOffStopMs = opts.engineOffStopMs ?? DEFAULT_ENGINE_OFF_STOP_MS;
    this.lowVoltStopMs = opts.lowVoltStopMs ?? 120_000;
    this.maxDurationMs = opts.maxDurationMs;
    this.warnBelowVolts = opts.warnBelowVolts;
    for (const key of Object.keys(opts.weights)) this.requests.set(key, pidRequest(deps.policy, key));
    // Without RPM in the weights (a PID list of the caller's own) the engine-off rules still need it: read it at the volts cadence.
    const hasRpm = [...this.requests.values()].some((r) => r.def.key === "rpm");
    this.rpmWatch = hasRpm ? null : pidRequest(deps.policy, "rpm");
    this.scheduler = new WeightedScheduler(opts.weights);
    this.stopped = new Promise((resolve) => {
      this.wakeStop = resolve;
    });
  }

  /** Logs on `first` (else connects) until a stop rule or `stop()`, writes the `end` line. Rejects (after an `end` line) if the first connection fails. */
  async run(first?: ElmSession): Promise<void> {
    if (this.started) throw new Error("Logger.run() called twice");
    this.started = true;
    this.running = true;
    this.startWall = this.deps.clock.now().getTime();
    this.startMono = this.deps.clock.mono();
    try {
      this.use(first ?? (await this.deps.session()));
    } catch (e) {
      this.finish(`reader unavailable (${codeOf(e)})`);
      throw e;
    }
    let reason: string;
    try {
      reason = await this.loop();
    } catch (e) {
      this.finish(`error (${failureOf(e)})`);
      throw e;
    }
    this.finish(reason);
  }

  /**
   * Ends the log after the request in flight (or at once, during a reconnect's wait or open) with
   * `reason`. A reconnect's session that opens after the stop is closed when it comes.
   */
  stop(reason: string): void {
    this.stopReason ??= reason;
    this.wakeStop();
  }

  status(): LoggerStatus {
    const until = this.endMono ?? this.deps.clock.mono();
    const elapsedMs = this.started ? Math.max(0, until - this.startMono) : 0;
    const ratePerPid: Record<string, number> = {};
    for (const [pid, n] of this.counts) ratePerPid[pid] = elapsedMs > 0 ? Math.round((n / (elapsedMs / 1000)) * 100) / 100 : 0;
    return {
      running: this.running,
      startedAt: this.started ? new Date(this.startWall).toISOString() : "",
      elapsedMs,
      samples: this.samples,
      gaps: this.gaps,
      ratePerPid,
      last: Object.fromEntries(this.last),
    };
  }

  /** Runs `fn` on the logger's session between two logger requests. Rejects with `[obd_reader_unavailable]` while it reconnects (a one-shot queued when the link is lost is rejected then, not left waiting), and with a `LogEndedError` when the log has ended or ends before the one-shot's turn. */
  runOneShot<T>(fn: (s: ElmSession) => Promise<T>): Promise<T> {
    if (!this.running) {
      return Promise.reject(new LogEndedError("No OBD log is running, so there is no logger session to read through."));
    }
    if (this.session === null) return Promise.reject(reconnecting());
    return new Promise<T>((resolve, reject) => {
      this.oneShots.push({ fn, resolve: resolve as (v: unknown) => void, reject });
    });
  }

  private async loop(): Promise<string> {
    const { clock } = this.deps;
    let nextVolts = clock.mono();
    this.lookAtClocks();
    for (;;) {
      // Before the stop rules: a sleep can run past one of them, and the file must say why.
      this.noteSleep(this.longestTurnMs());
      const stop = this.checkStop();
      if (stop !== null) return stop;

      const mono = clock.mono();
      await this.drainOneShots();
      this.noteSleep(Infinity);

      let lost: string | null;
      if (mono >= nextVolts) {
        nextVolts = mono + this.voltsEveryMs;
        lost = await this.readVolts();
        if (lost === null && this.rpmWatch !== null) lost = await this.readPid(this.rpmWatch);
      } else {
        lost = await this.readPid(this.scheduledRequest(this.scheduler.next()));
      }
      if (lost !== null) {
        // The link may be lost because the Mac slept: the reconnect's gap starts after the sleep's.
        this.noteSleep(this.longestTurnMs());
        const end = await this.reconnect(lost);
        if (end !== null) return end;
        this.lookAtClocks();
      }
    }
  }

  private use(session: ElmSession): void {
    this.session = session;
    this.troubled = null;
    session.onSetUpAgain = () => {
      const now = this.clocks();
      this.restarted = { from: this.restarted?.from ?? this.troubled ?? this.asked, to: now };
      this.troubled = null;
      // The line that waited for this is sent now.
      this.asked = now;
    };
  }

  private clocks(): { wall: number; mono: number } {
    return { wall: this.deps.clock.now().getTime(), mono: this.deps.clock.mono() };
  }

  /** After each send: whether the reader is out of step with it, and since when. */
  private noteTrouble(session: ElmSession, failed: boolean): void {
    if (failed || session.promptOwed) this.troubled ??= this.asked;
    else this.troubled = null;
  }

  /** The gap of a restart, before the line of the request that found the reader set up again. */
  private noteRestart(): void {
    const r = this.restarted;
    if (r === null) return;
    this.restarted = null;
    this.gap(new Date(r.from.wall), new Date(r.to.wall), r.from.mono, r.to.mono, "reader restarted", 0);
  }

  private lookAtClocks(): void {
    this.seenWall = this.deps.clock.now().getTime();
    this.seenMono = this.deps.clock.mono();
  }

  /** The longest a turn's own lines can take, with slack for a busy Mac. */
  private longestTurnMs(): number {
    return LINES_PER_TURN * (this.session?.longestSendMs ?? 0) + SLEEP_JUMP_MS;
  }

  /** Writes a `mac slept` gap when the time since the last look is a sleep: longer than `limitMs`, or the wall clock ran on without the monotonic one. */
  private noteSleep(limitMs: number): void {
    const wall0 = this.seenWall;
    const mono0 = this.seenMono;
    this.lookAtClocks();
    const passed = this.seenMono - mono0;
    if (passed > limitMs || this.seenWall - wall0 - passed > SLEEP_JUMP_MS) {
      this.gap(new Date(wall0), new Date(this.seenWall), mono0, this.seenMono, "mac slept", 0);
    }
  }

  /** The first stop rule that holds, or null. */
  private checkStop(): string | null {
    if (this.stopReason !== null) return this.stopReason;
    const m = this.deps.clock.mono();
    const offs = [this.rpmZeroSince, this.quietSince].filter((x): x is number => x !== null);
    const offSince = offs.length > 0 ? Math.min(...offs) : null;
    if (offSince !== null && this.lowSince !== null && m - Math.max(offSince, this.lowSince) >= this.lowVoltStopMs) {
      return "engine off, low voltage";
    }
    if (offSince !== null && m - offSince >= this.engineOffStopMs) return "engine off";
    if (this.maxDurationMs !== undefined && m - this.startMono >= this.maxDurationMs) return DURATION_REACHED;
    return null;
  }

  /** One request, timed. */
  private async timed<T>(fn: (s: ElmSession) => Promise<T>): Promise<{ ok: T; t: string; m: number; lat: number } | { err: unknown }> {
    const session = this.session;
    if (session === null) return { err: new BridgeError("obd_reader_unavailable", "no session") };
    this.asked = this.clocks();
    let ok: T;
    try {
      ok = await fn(session);
    } catch (err) {
      this.noteRestart();
      this.noteTrouble(session, true);
      return { err };
    }
    this.noteTrouble(session, false);
    const { wall, mono } = this.asked;
    const lat = this.deps.clock.mono() - mono;
    this.noteRestart();
    return { ok, t: new Date(wall + lat / 2).toISOString(), m: Math.round(mono + lat / 2 - this.startMono), lat: Math.round(lat) };
  }

  private scheduledRequest(key: string): PidRequest {
    const req = this.requests.get(key);
    if (!req) throw new Error(`no request for ${key}`);
    return req;
  }

  /** Reads one PID (recorded as a sample like any other); returns a link-lost reason, or null. */
  private async readPid(req: PidRequest): Promise<string | null> {
    const r = await this.timed((s) => s.send(req.line));
    if ("err" in r) return this.sendFailed(r.err, req.hex);
    const got = currentValue(req.def, r.ok);
    if ("value" in got) {
      this.sample(req.hex, got.value, r.t, r.m, r.lat, got.source === ENGINE_MODULE ? undefined : sourceHex(got.source));
      this.quietSince = null;
      if (req.def.key === "rpm") {
        if (got.value > 0) this.rpmZeroSince = null;
        else this.rpmZeroSince ??= this.deps.clock.mono();
      }
    } else {
      this.error(req.hex, got.status, r.t, r.m);
      // A status (NO DATA, bus errors) or an empty reply is the car not answering; a mismatch is an answer.
      if (got.status !== "mismatch") this.quietSince ??= this.deps.clock.mono();
    }
    return null;
  }

  /** Reads `ATRV`; returns a link-lost reason, or null. */
  private async readVolts(): Promise<string | null> {
    const r = await this.timed((s) => s.volts());
    if ("err" in r) return this.sendFailed(r.err, "ATRV");
    if (r.ok === null) {
      this.error("ATRV", "bad_reply", r.t, r.m);
      return null;
    }
    this.sample("ATRV", r.ok, r.t, r.m, r.lat);
    if (this.warnBelowVolts !== undefined && r.ok < this.warnBelowVolts) this.lowSince ??= this.deps.clock.mono();
    else this.lowSince = null;
    return null;
  }

  /** A send that threw: a timeout (the session says whether it is lost), the link (lost), or a refusal (fatal, never retried). */
  private sendFailed(e: unknown, pid: string): string | null {
    const { clock } = this.deps;
    if (e instanceof BridgeError && e.code === "obd_line_refused") throw e;
    this.quietSince ??= clock.mono();
    if (e instanceof BridgeError && e.code === "obd_timeout") {
      this.error(pid, e instanceof UnsentError ? "reader_busy" : "timeout", clock.now().toISOString(), Math.round(clock.mono() - this.startMono));
      return this.session?.lost === true ? "reader stopped answering" : null;
    }
    return `bluetooth link lost (${cleanText(codeOf(e), 80)})`;
  }

  /** Closes the lost session and reconnects with backoff; writes the gap line. Returns an end reason if a stop rule ended the log meanwhile. */
  private async reconnect(reason: string): Promise<string | null> {
    const { clock } = this.deps;
    const from = clock.now();
    const m0 = clock.mono();
    this.quietSince ??= m0;
    this.observe((o) => o.link(false, reason));
    try {
      this.session?.close();
    } catch {
      // Already closed.
    }
    this.session = null;
    const waiting = this.oneShots;
    this.oneShots = [];
    for (const job of waiting) job.reject(reconnecting());
    let attempts = 0;
    let end: string | null = null;
    let lastError: string | undefined;
    for (;;) {
      end = this.checkStop();
      if (end !== null) break;
      attempts++;
      await Promise.race([this.deps.sleep(Math.min(1000 * 2 ** (attempts - 1), BACKOFF_CAP_MS)), this.stopped]);
      if (this.stopReason !== null) continue;
      // An open can take long (a Bluetooth LE scan): a stop does not wait for it.
      const opening = this.deps.session();
      const got = await Promise.race([
        opening.then(
          (session) => ({ session }),
          (error: unknown) => ({ error }),
        ),
        this.stopped.then(() => null),
      ]);
      if (got === null) {
        // Stopped first. A session that comes later is closed (it would hold the reader); a later failure is no one's.
        opening.then(
          (late) => {
            try {
              late.close();
            } catch {
              // Already closed.
            }
          },
          () => {},
        );
        continue;
      }
      if ("session" in got) {
        this.use(got.session);
        this.observe((o) => o.link(true));
        break;
      }
      // Try again after the next wait; the gap line says why the last open failed.
      lastError = cleanText(got.error instanceof Error ? got.error.message : String(got.error), LAST_ERROR_MAX);
    }
    this.gap(from, clock.now(), m0, clock.mono(), reason, attempts, lastError);
    return end;
  }

  private async drainOneShots(): Promise<void> {
    while (this.session !== null && this.oneShots.length > 0) {
      const job = this.oneShots.shift();
      if (!job) break;
      this.asked = this.clocks();
      const { session } = this;
      let failed = false;
      try {
        job.resolve(await job.fn(session));
      } catch (e) {
        failed = true;
        job.reject(e);
      }
      this.noteTrouble(session, failed);
      this.noteRestart();
    }
  }

  private sample(pid: string, v: number, t: string, m: number, lat: number, src?: string): void {
    this.append({ t, m, pid, v, lat, ...(src === undefined ? {} : { src }) });
    this.samples++;
    this.counts.set(pid, (this.counts.get(pid) ?? 0) + 1);
    const shown = this.last.get(pid);
    if (src === undefined || shown === undefined || shown.src === src) this.last.set(pid, { v, t, ...(src === undefined ? {} : { src }) });
  }

  private error(pid: string, status: string, t: string, m: number): void {
    this.append({ type: "error", t, m, pid, status });
  }

  private gap(from: Date, to: Date, m0: number, m1: number, reason: string, attempts: number, lastError?: string): void {
    this.append({
      type: "gap",
      from: from.toISOString(),
      to: to.toISOString(),
      m0: Math.round(m0 - this.startMono),
      m1: Math.round(m1 - this.startMono),
      reason,
      attempts,
      ...(lastError === undefined ? {} : { lastError }),
    });
    this.gaps++;
  }

  private append(l: SessionLine): void {
    this.deps.writer.append(l);
    this.observe((o) => o.line(l));
  }

  /** Calls the observer, if any; whatever it throws is dropped, so it can never change the log. */
  private observe(fn: (o: LoggerObserver) => void): void {
    const o = this.deps.observer;
    if (o === undefined) return;
    try {
      fn(o);
    } catch {
      // The observer's failure is its own (the dashboard logs its own errors).
    }
  }

  private finish(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.running = false;
    const { clock } = this.deps;
    this.endMono = clock.mono();
    const end: SessionLine = {
      type: "end",
      t: clock.now().toISOString(),
      m: Math.round(this.endMono - this.startMono),
      reason,
      samples: this.samples,
      gaps: this.gaps,
    };
    try {
      this.deps.writer.append(end);
    } finally {
      // Told even when a full disk took no end line: the log is over, and a page must not go on saying it records.
      this.observe((o) => o.line(end));
      this.deps.writer.close();
      const session = this.session;
      this.session = null;
      if (session !== null) {
        session.onSetUpAgain = null;
        // Left open, it is its owner's again: on classic Bluetooth a reader that is closed cannot be opened again without a new pairing.
        if (!KEEPS_READER.has(reason)) {
          try {
            session.close();
          } catch {
            // Already closed.
          }
        }
      }
      const pending = this.oneShots;
      this.oneShots = [];
      for (const job of pending) {
        job.reject(new LogEndedError(`The OBD log ended (${cleanText(reason, 80)}) before this read could run. Ask again.`));
      }
    }
  }
}
