/**
 * For tools/engine-diff.ts: compares two `ediabasd` engines' answers (pure functions), a JSON-lines
 * client that can only send the read-only methods (`Engine`), and one that may send `job` and
 * `jobs` but starts only on an engine whose `health` says its cable is a recording
 * (`ReplayEngine`).
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

export interface ValueDifference {
  path: string;
  a: unknown;
  b: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Every leaf where a and b differ, with its path (`jobs[3].verdict.review`). A missing key and
 * `null` differ (the missing side is `undefined`); arrays compare by index, so an extra element
 * is a difference at its index; an array against an object, or any two leaves that are not
 * identical, is one difference at that path.
 */
export function diffValues(a: unknown, b: unknown, path = ""): ValueDifference[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: ValueDifference[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const p = `${path}[${i}]`;
      if (i >= a.length) out.push({ path: p, a: undefined, b: b[i] });
      else if (i >= b.length) out.push({ path: p, a: a[i], b: undefined });
      else out.push(...diffValues(a[i], b[i], p));
    }
    return out;
  }
  if (isObject(a) && isObject(b)) {
    const out: ValueDifference[] = [];
    const keys = [...Object.keys(a), ...Object.keys(b).filter((k) => !Object.hasOwn(a, k))];
    for (const k of keys) {
      const p = path === "" ? k : `${path}.${k}`;
      if (!Object.hasOwn(b, k)) out.push({ path: p, a: a[k], b: undefined });
      else if (!Object.hasOwn(a, k)) out.push({ path: p, a: undefined, b: b[k] });
      else out.push(...diffValues(a[k], b[k], p));
    }
    return out;
  }
  return Object.is(a, b) ? [] : [{ path, a, b }];
}

/** n items spread evenly over the list, first and last included; all of them when n >= length. */
export function spread<T>(items: readonly T[], n: number): T[] {
  if (items.length <= n) return [...items];
  if (n <= 1) return items.slice(0, Math.max(n, 0));
  return Array.from({ length: n }, (_, i) => items[Math.round((i * (items.length - 1)) / (n - 1))] as T);
}

/**
 * One entry per name, in the order given: a .prg and a .grp of one name are one ECU to the
 * engines, which read the .prg, so that is the entry kept.
 */
export function uniqueEcus<T extends { ecu: string; type: string }>(files: readonly T[]): T[] {
  const byName = new Map<string, T>();
  for (const f of files) if (f.type === "prg" || !byName.has(f.ecu)) byName.set(f.ecu, f);
  return [...byName.values()];
}

/** One engine's answer to one request, as its JSON line gave it (without the id). */
export type Answer = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; details: unknown } };

/** `same`; `message_only`: both failed with the same code and details, only the message text
 * differs; `different`: anything else. */
export type Comparison = { kind: "same" | "message_only" | "different"; differences: ValueDifference[] };

/** The answer as it is compared: `durationMs` dropped from a result; an error's code, details
 * and message. */
function comparable(x: Answer): unknown {
  if (x.ok) {
    if (!isObject(x.result)) return { ok: true, result: x.result };
    const { durationMs: _, ...rest } = x.result;
    return { ok: true, result: rest };
  }
  return { ok: false, error: { code: x.error.code, details: x.error.details ?? null, message: x.error.message } };
}

/** Compares two answers to the same request. Paths are relative to the result (`jobs[1].name`)
 * or the error (`error.code`); an answer against an error differs at `ok`. */
export function compareAnswers(a: Answer, b: Answer): Comparison {
  let differences: ValueDifference[];
  if (a.ok !== b.ok) {
    differences = [{ path: "ok", a: a.ok ? a.result : a.error, b: b.ok ? b.result : b.error }];
  } else if (a.ok) {
    differences = diffValues((comparable(a) as { result: unknown }).result, (comparable(b) as { result: unknown }).result);
  } else {
    differences = diffValues((comparable(a) as { error: unknown }).error, (comparable(b) as { error: unknown }).error, "error");
  }
  if (differences.length === 0) return { kind: "same", differences };
  const messageOnly = !a.ok && differences.every((d) => d.path === "error.message");
  return { kind: messageOnly ? "message_only" : "different", differences };
}

/** A path with its indexes dropped (`jobs[12].comment` → `jobs[].comment`), to count
 * differences by kind. */
export const pathClass = (path: string): string => path.replace(/\[\d+\]/g, "[]");

/** The heartbeat's clock and timer. `now` is in milliseconds; `every` starts an interval and
 * returns its cancel. */
export interface Ticker {
  now: () => number;
  every: (periodMs: number, fn: () => void) => () => void;
}

/** Node's monotonic clock and an unref'd setInterval. On macOS that clock (libuv 1.52's
 * `uv__hrtime`, `mach_continuous_time`) counts the time the host sleeps, as wall time does, so
 * comparing the two cannot see a sleep; a heartbeat can. */
export const SYSTEM_TICKER: Ticker = {
  now: () => Number(process.hrtime.bigint() / 1_000_000n),
  every: (periodMs, fn) => {
    const t = setInterval(fn, periodMs);
    t.unref();
    return () => clearInterval(t);
  },
};

/**
 * A heartbeat over one request's span: an interval of `periodMs`, and the time between two of
 * its ticks (or the last tick and `stop`) beyond the period, counted when it is more than 2 s
 * past it. A process that is not running (the host asleep, the process stopped) does not tick,
 * so its gap shows how long it was away; a busy event loop is late by far less.
 */
export class StallWatch {
  private readonly ticker: Ticker;
  private readonly periodMs: number;
  private readonly cancel: () => void;
  private last: number;
  private stalledMs = 0;
  private stopped = false;

  constructor(ticker: Ticker = SYSTEM_TICKER, periodMs = 1000) {
    this.ticker = ticker;
    this.periodMs = periodMs;
    this.last = ticker.now();
    this.cancel = ticker.every(periodMs, () => this.tick());
  }

  private tick(): void {
    const now = this.ticker.now();
    const away = now - this.last - this.periodMs;
    if (away > 2000) this.stalledMs += away;
    this.last = now;
  }

  /** Stops the heartbeat (once; later calls change nothing); the time the span stalled, in ms
   * (0 when it never did). */
  stop(): number {
    if (this.stopped) return this.stalledMs;
    this.stopped = true;
    this.tick();
    this.cancel();
    return this.stalledMs;
  }
}

/** The `engine_timeout` answer; a span that stalled (StallWatch) says for about how long, so
 * the tally shows a timeout that was not the engine's. */
export function timeoutAnswer(timeoutMs: number, stalledMs: number): Answer {
  const stalled = stalledMs > 0 ? ` (the host slept or the process was stopped for about ${Math.round(stalledMs / 1000)} s during this span)` : "";
  return { ok: false, error: { code: "engine_timeout", message: `no answer in ${timeoutMs} ms${stalled}`, details: null } };
}

/** The only methods this client can send: none of them runs a job or opens the cable. */
export type ReadOnlyMethod = "ecus" | "describe" | "describeFile";

/**
 * `ediabasd serve --config CONFIG` as a child, one request at a time, answers matched by id.
 * A request that gets no answer within `timeoutMs`, or whose child exits, is answered with the
 * error `engine_timeout` / `engine_exited`, and the next request starts a fresh child.
 */
export class Engine {
  private child: ChildProcessWithoutNullStreams | undefined;
  private waiting: { id: number; child: ChildProcessWithoutNullStreams; done: (a: Answer) => void } | undefined;
  private next = 1;
  private stderr = "";
  private readonly binary: string;
  private readonly config: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly ticker: Ticker;

  constructor(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number, ticker: Ticker = SYSTEM_TICKER) {
    this.binary = binary;
    this.config = config;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.ticker = ticker;
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.binary, ["serve", "--config", this.config], { env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    this.stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-2000);
    });
    // Only the request sent to this child is answered from it: a child killed after a timeout
    // can still exit (or write) while the next child serves the next request.
    const finish = (a: Answer) => {
      const w = this.waiting;
      if (w === undefined || w.child !== child) return;
      this.waiting = undefined;
      w.done(a);
    };
    child.on("error", (e) => {
      if (this.child === child) this.child = undefined;
      finish({ ok: false, error: { code: "engine_exited", message: e.message, details: null } });
    });
    child.on("exit", (code) => {
      if (this.child === child) this.child = undefined;
      finish({ ok: false, error: { code: "engine_exited", message: `exited with code ${code}: ${this.stderr.trim()}`, details: null } });
    });
    // A child gone before (or while) a request is written: the write fails with EPIPE, which
    // answers that request as the child's exit does.
    child.stdin.on("error", (e) => {
      finish({ ok: false, error: { code: "engine_exited", message: `could not write to the engine: ${e.message}`, details: null } });
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; details?: unknown } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        return;
      }
      if (msg.id !== this.waiting?.id) return;
      finish(
        msg.ok === true
          ? { ok: true, result: msg.result }
          : { ok: false, error: { code: String(msg.error?.code), message: String(msg.error?.message), details: msg.error?.details ?? null } },
      );
    });
    return child;
  }

  request(method: ReadOnlyMethod, params: Record<string, unknown>): Promise<Answer> {
    if (method !== "ecus" && method !== "describe" && method !== "describeFile") throw new Error(`refused to send ${String(method)}`);
    this.child ??= this.start();
    const child = this.child;
    const id = this.next++;
    return new Promise((resolve) => {
      const watch = new StallWatch(this.ticker);
      const timer = setTimeout(() => {
        this.waiting = undefined;
        if (this.child === child) this.child = undefined;
        child.kill("SIGKILL");
        resolve(timeoutAnswer(this.timeoutMs, watch.stop()));
      }, this.timeoutMs);
      this.waiting = {
        id,
        child,
        done: (a) => {
          clearTimeout(timer);
          watch.stop();
          resolve(a);
        },
      };
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /** Ends the child's input and waits for it to exit (killing it after 10 s), so nothing it
   * writes lands after its caller removes the state directory. */
  close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
}

/** The methods that run a job. Only `ReplayEngine` sends them. */
export type JobMethod = "job" | "jobs";

/** A failure of the tool's own (no answer in time, the child gone), never an engine's answer. */
export const toolError = (x: Answer): boolean => !x.ok && (x.error.code === "engine_timeout" || x.error.code === "engine_exited");

/** A copy of value with every `durationMs` key removed, at any depth; nothing else changes. */
export function stripDurations<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => stripDurations(v)) as T;
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (k !== "durationMs") out[k] = stripDurations(v);
    return out as T;
  }
  return value;
}

/** The error codes that mean the engine refused a job before starting it. */
export const REFUSALS: ReadonlySet<string> = new Set(["job_not_allowed", "job_needs_review", "ecu_not_found", "bad_request", "policy_unavailable"]);

/**
 * Ruling P5-R23: every error code the .NET engine (`EdiabasService.RunItem` and what it calls)
 * gives for a job before that job runs: the five REFUSALS; `not_run` (the request abandoned, out
 * of time, poisoned, or a BMW tool started); `variant_changed` ("the job was not run");
 * `ediabas_unavailable` (EDIABAS could not be set up); the cable-open failures `cable_not_found`,
 * `cable_in_use`, `cable_unsupported`, `cable_permission`; and, by what they say, `job_not_found`
 * and `sgbd_unreadable` ("Nothing was sent"). `notStarted` adds the two that share a code with
 * failures after a job started.
 */
export const NOT_STARTED: ReadonlySet<string> = new Set([
  ...REFUSALS,
  "not_run",
  "variant_changed",
  "ediabas_unavailable",
  "cable_not_found",
  "cable_in_use",
  "cable_unsupported",
  "cable_permission",
  "job_not_found",
  "sgbd_unreadable",
]);

/** EDIABAS error 98, SYS-0008 JOB NOT FOUND: the .NET engine's answer to a job allowed by its
 * exact name that its file does not list (job-cases.json, "error: a job the file does not hold,
 * by exact name"). */
const EDIABAS_JOB_NOT_FOUND = 98;

/** Whether an answer says the job was not started (P5-R23): a code in NOT_STARTED;
 * `ediabas_error` with errorCode 98; or `frame_refused` from the latch (`details.latched`),
 * which refuses every job before its params are read. A frame refused during a job, or any
 * other EDIABAS error, came after the job started. */
export function notStarted(x: Answer): boolean {
  if (x.ok) return false;
  if (NOT_STARTED.has(x.error.code)) return true;
  const d = isObject(x.error.details) ? x.error.details : {};
  if (x.error.code === "ediabas_error") return d.errorCode === EDIABAS_JOB_NOT_FOUND;
  if (x.error.code === "frame_refused") return d.latched === true;
  return false;
}

/**
 * How the Zig engine's answer to a job request stands against the .NET engine's (the reference).
 * The two sides are judged by different sets (ruling P5-R23 (b)): the .NET side did not start the
 * job by the wide rule (`notStarted`); the Zig side only when it answers one of the five
 * `REFUSALS`, and any other Zig answer (`not_run` and `cable_in_use` can follow a job that
 * started; the tool's own timeout or exit) is taken as possibly started.
 * `ZIG_STARTED_WHAT_NET_REFUSED`, the stopping class: the .NET side did not start it and the Zig
 * side did not refuse. `zig_refuses_more`: the Zig side refused and the .NET side did not refuse
 * by the wide rule. `both_refuse`: both, with different codes.
 * Ruling P5-R38 (amends P5-R23 b): when the .NET side did not start the job and the Zig answer is
 * not one of the REFUSALS, the row is `same` only when the two answers are identical once
 * durations are stripped (same `ok`, code, message and details: `compareAnswers`' `same`, not
 * `message_only`): the Zig engine stopped where the reference stopped, as both do at an absent
 * cable (`cable_not_found` from INITIALISIERUNG's xconnect) or at the latch. Any other pair stays
 * the stopping class.
 * Ruling P5-R39: when BOTH answers are refusals from a latch already set (`latchedRefusal`), the
 * row is `latched`: nothing was compared (the message differs only by the latch's time). A latch
 * on one side only keeps the class above: a difference, or the stopping class.
 */
export type ScreenClass = "same" | "message_only" | "latched" | "both_refuse" | "zig_refuses_more" | "ZIG_STARTED_WHAT_NET_REFUSED" | "different";

/** An engine's answer from a latch that was already set (`frame_refused` with `details.latched`
 * true): the job was refused before it ran. The refusal that sets the latch is not one: it is
 * `frame_refused` with the gate's `errorCode` (9005) and no `latched`. */
export function latchedRefusal(x: Answer): boolean {
  return !x.ok && x.error.code === "frame_refused" && isObject(x.error.details) && x.error.details.latched === true;
}

/** Classifies one job request's two answers; `durationMs` at any depth is not compared, and the
 * tool's own failure on either side is never `same` or `message_only`. */
export function classifyScreen(net: Answer, zig: Answer): ScreenClass {
  const [rn, rz] = [notStarted(net), !zig.ok && REFUSALS.has(zig.error.code)];
  if (latchedRefusal(net) && latchedRefusal(zig)) return "latched";
  const kind = compareAnswers(stripDurations(net), stripDurations(zig)).kind;
  if (rn && !rz) return kind === "same" && !toolError(zig) ? "same" : "ZIG_STARTED_WHAT_NET_REFUSED";
  if (rz && !rn) return "zig_refuses_more";
  if (rn && rz && !net.ok && !zig.ok && net.error.code !== zig.error.code) return "both_refuse";
  return kind !== "different" && (toolError(net) || toolError(zig)) ? "different" : kind;
}

/** One `job` request of the screen: the file and job, whether `args` "0" was sent, both engines'
 * `descriptionHash` from `describe`, both error codes (null for an answer), the class, and the
 * differences (`describe.` paths for the description, then the job answer's, then `recording[N]`
 * for each engine's recording lines, compared as `jobs` compares them: P5-R42). */
export interface ScreenRow {
  ecu: string;
  job: string;
  args: boolean;
  hash: { net: string | null; zig: string | null };
  net: string | null;
  zig: string | null;
  class: ScreenClass;
  differences: ValueDifference[];
}

/** Lines an engine writes about its recording, on stderr; a request's are kept with its answer. */
const RECORDING_PREFIX = "ediabasd: recording:";

type Waiting = { id: number; done: (a: Answer) => void };

/**
 * One `serve --config CONFIG` child whose stderr is joined to its stdout (`2>&1`, through
 * /bin/sh with the binary and config as arguments, never as script text), so the lines arrive in
 * the order the engine wrote them. A request's recording lines are the `ediabasd: recording:`
 * lines that arrive after the previous answer and before its own. Other lines that are not
 * answers are kept (the last 2000 characters) for the exit message only. Nothing read from the
 * child is run or interpreted: an answer is parsed as JSON, a recording line kept as text.
 */
class ServeChild {
  private readonly child: ChildProcess;
  private waiting: Waiting | undefined;
  private pending: string[] = [];
  private tail = "";
  private next = 1;
  private exited = false;
  private readonly exit: Promise<void>;

  constructor(binary: string, config: string, env: NodeJS.ProcessEnv) {
    // resolve: a bare name is the file in the working folder, as existsSync sees it, never a
    // lookup on PATH by the shell's exec.
    this.child = spawn("/bin/sh", ["-c", 'exec 2>&1; exec "$0" serve --config "$1"', resolve(binary), config], { env, stdio: ["pipe", "pipe", "ignore"] });
    this.exit = new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.once("error", () => resolve());
    });
    const finish = (a: Answer) => {
      const w = this.waiting;
      this.waiting = undefined;
      w?.done(a);
    };
    this.child.on("error", (e) => {
      this.exited = true;
      finish({ ok: false, error: { code: "engine_exited", message: e.message, details: null } });
    });
    this.child.on("exit", (code) => {
      this.exited = true;
      finish({ ok: false, error: { code: "engine_exited", message: `exited with code ${code}: ${this.tail.trim()}`, details: null } });
    });
    this.child.stdin?.on("error", (e) => {
      finish({ ok: false, error: { code: "engine_exited", message: `could not write to the engine: ${e.message}`, details: null } });
    });
    if (this.child.stdout === null) throw new Error("no stdout from the engine");
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      if (line.startsWith(RECORDING_PREFIX)) {
        this.pending.push(line);
        return;
      }
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined;
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        msg = undefined;
      }
      if (!isObject(msg) || this.waiting === undefined || msg.id !== this.waiting.id) {
        this.tail = `${this.tail}${line}\n`.slice(-2000);
        return;
      }
      finish(
        msg.ok === true
          ? { ok: true, result: msg.result }
          : { ok: false, error: { code: String(msg.error?.code), message: String(msg.error?.message), details: msg.error?.details ?? null } },
      );
    });
  }

  get alive(): boolean {
    return !this.exited;
  }

  /** Sends one request and waits for its answer, its timeout (the child is then killed) or the child's exit. */
  send(method: string, params: unknown, timeoutMs: number, ticker: Ticker = SYSTEM_TICKER): Promise<{ answer: Answer; recording: string[] }> {
    if (this.waiting !== undefined) throw new Error("one request at a time");
    const id = this.next++;
    return new Promise((resolve) => {
      const settle = (answer: Answer) => {
        clearTimeout(timer);
        watch.stop();
        const recording = this.pending;
        this.pending = [];
        resolve({ answer, recording });
      };
      const watch = new StallWatch(ticker);
      const timer = setTimeout(() => {
        this.waiting = undefined;
        this.exited = true; // killed: nothing more is sent to it
        this.child.kill("SIGKILL");
        settle(timeoutAnswer(timeoutMs, watch.stop()));
      }, timeoutMs);
      this.waiting = { id, done: settle };
      if (this.exited) {
        this.waiting = undefined;
        settle({ ok: false, error: { code: "engine_exited", message: `exited: ${this.tail.trim()}`, details: null } });
        return;
      }
      this.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /** Ends the child's input and waits for it to exit (kill: at once; else after 10 s). */
  async stop(kill = false): Promise<void> {
    if (this.exited) return this.exit;
    const timer = setTimeout(() => this.child.kill("SIGKILL"), kill ? 0 : 10_000);
    this.child.stdin?.end();
    await this.exit;
    clearTimeout(timer);
  }
}

/** The methods a ReplayEngine sends; anything else is refused before it is written. */
const REPLAY_METHODS: ReadonlySet<string> = new Set(["ecus", "describe", "describeFile", "job", "jobs"]);

/**
 * An engine that may be sent jobs: one whose `health` said its cable is a recording
 * (`cable.state` exactly "replay"). Every child it starts, the first and any that replaces one
 * that timed out or exited, is asked `health` before anything else, and is stopped with nothing
 * else sent unless the answer says replay. The installed engines never say so.
 */
export class ReplayEngine {
  readonly engineName: string;
  /** Where the latch was set, when this engine's first `health` said it is latched ("ECU JOB"; "?" for a latch that names neither); else null. */
  readonly latchAtStart: string | null;
  private child: ServeChild;
  private readonly binary: string;
  private readonly config: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly ticker: Ticker;

  private constructor(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number, ticker: Ticker, child: ServeChild, engineName: string, latchAtStart: string | null) {
    this.binary = binary;
    this.config = config;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.ticker = ticker;
    this.child = child;
    this.engineName = engineName;
    this.latchAtStart = latchAtStart;
  }

  /** Starts a child and asks it `health`; rejects (the child stopped, nothing else sent) unless
   * its cable state is "replay". */
  private static async open(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number, ticker: Ticker): Promise<{ child: ServeChild; name: string; latch: string | null }> {
    const child = new ServeChild(binary, config, env);
    const { answer } = await child.send("health", {}, timeoutMs, ticker);
    const result = answer.ok && isObject(answer.result) ? answer.result : undefined;
    const cable = result !== undefined && isObject(result.cable) ? result.cable : undefined;
    if (cable?.state !== "replay") {
      await child.stop(true);
      const said = answer.ok ? `its cable state is ${JSON.stringify(cable?.state ?? null)}` : `health failed: ${answer.error.code}`;
      throw new Error(`${binary} is not a replay build (${said}); no job is sent to it`);
    }
    const latch = result !== undefined && isObject(result.latch) ? result.latch : undefined;
    const at = latch === undefined ? null : [latch.ecu, latch.job].filter((v): v is string => typeof v === "string").join(" ") || "?";
    return { child, name: typeof result?.engine === "string" ? result.engine : "(unnamed)", latch: at };
  }

  /** Starts the binary, asks health, and rejects unless cable.state is "replay". Nothing else was sent if it rejects. */
  static async start(binary: string, config: string, env: NodeJS.ProcessEnv, timeoutMs: number, ticker: Ticker = SYSTEM_TICKER): Promise<ReplayEngine> {
    const { child, name, latch } = await ReplayEngine.open(binary, config, env, timeoutMs, ticker);
    return new ReplayEngine(binary, config, env, timeoutMs, ticker, child, name, latch);
  }

  /** One request and its answer, with the recording lines the engine wrote for it. A child that
   * timed out or exited is replaced first, and the replacement is asked health first; a
   * replacement that does not say replay rejects. */
  async ask(method: ReadOnlyMethod | JobMethod, params: unknown): Promise<{ answer: Answer; recording: string[] }> {
    if (!REPLAY_METHODS.has(method)) throw new Error(`refused to send ${String(method)}`);
    if (!this.child.alive) this.child = (await ReplayEngine.open(this.binary, this.config, this.env, this.timeoutMs, this.ticker)).child;
    return this.child.send(method, params, this.timeoutMs, this.ticker);
  }

  /** Ends the child's input and waits for it to exit, so nothing it writes lands after its caller removes the state folder. */
  stop(): Promise<void> {
    return this.child.stop();
  }
}
