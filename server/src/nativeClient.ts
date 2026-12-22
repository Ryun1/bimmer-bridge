/**
 * The native backend: `ediabasd serve` as a child process, JSON lines over stdio
 * (docs/api.md, "Transport: `ediabasd` stdio"). One request at a time; a request is never resent. If the
 * child exits or stops answering during a request that runs a job, the call fails with
 * `ediabas_request_lost` (it may have run on the car) and the next call starts a fresh child.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  DescribeFileJobSchema,
  DescribeFileListSchema,
  DescribeJobSchema,
  DescribeListSchema,
  EcusSchema,
  FileTableSchema,
  JobResultSchema,
  JobsResponseSchema,
  type DescribeFileJob,
  type DescribeFileList,
  type DescribeJob,
  type DescribeList,
  type EcuList,
  type FileTable,
  type JobResult,
  type JobsResponse,
} from "./apiTypes.js";
import { StoppedAtWrite, type AtWrite, type EdiabasBackend, type JobRequest } from "./backend.js";
import type { MacLatchEvent } from "./macLatch.js";
import { BridgeError, cleanText, configError, ediabasBusy, engineAnswerUnreadable, engineBadResponse, engineError, engineItemErrorText, engineRequestLost, enginePinMismatch, engineUnavailable, invalidArguments, sentRecordUnusable, sentRecordUnusableUnlatched } from "./errors.js";

// gate, latch, approvals and cable.holders are absent from an engine before them: a missing
// gate is a mismatch (gateMatches), the others say nothing.
export const NativeHealthSchema = z.object({
  engine: z.string(),
  version: z.string(),
  kline: z.string(),
  ecuPath: z.string(),
  cable: z.object({
    state: z.string(),
    port: z.string().nullable().optional(),
    latency: z.string().nullable().optional(),
    /** The current user's other processes that have the cable open. */
    holders: z.array(z.object({ pid: z.number().int(), name: z.string() })).optional(),
    /** True when the engine's holder lookup failed (holders is then empty and says nothing); absent from an engine before it, and when the lookup answered. */
    holdersFailed: z.boolean().optional(),
  }),
  policyVersion: z.number().int().nullable().optional(),
  policySha256: z.string().nullable().optional(),
  /** libkline's frame gate: its rule version, the first 12 hex digits of its built-in telegrams.json, and whether both are its own. */
  gate: z.object({ ruleVersion: z.number().int().nullable(), list: z.string().nullable(), matches: z.boolean() }).optional(),
  /** What the frame gate refused, once it has latched; null when it has not. */
  latch: z
    .object({
      at: z.string(),
      ecu: z.string().nullable().optional(),
      job: z.string().nullable().optional(),
      what: z.string(),
      reason: z.string(),
      concept: z.string().nullable().optional(),
      frame: z.string().nullable().optional(),
      frameLength: z.number().int().nullable().optional(),
    })
    .nullable()
    .optional(),
  /** reviewedJobs in ediabasd's config, as the engine read it for this answer. */
  approvals: z.object({ pinned: z.number().int(), ignored: z.number().int(), entries: z.array(z.string()), hash: z.string() }).optional(),
  /** Why the engine could not re-read its config (approvals is then the last good list); null when the last re-read was good. */
  approvalsProblem: z.string().nullable().optional(),
  /** The latch file the engine reads and writes; null for a latch kept in memory. */
  latchPath: z.string().nullable().optional(),
  /**
   * The folder latchPath is in, and the config's traceDir and recordDir as written (whether or
   * not they exist). Absent from an engine before them; null where there is no such folder: no
   * state folder with a latch kept in memory, no trace or record folder configured.
   */
  stateDir: z.string().nullable().optional(),
  /** Where stateDir comes from: the config's stateDir, or XDG_STATE_HOME/HOME; null with no state folder. */
  stateDirFrom: z.enum(["config", "environment"]).nullable().optional(),
  traceDir: z.string().nullable().optional(),
  recordDir: z.string().nullable().optional(),
  /** 1 when every job and jobs answer carries `sent`, what the engine sent (docs/api.md); absent from an engine before it. */
  sentLog: z.number().int().optional(),
});
export type NativeHealth = z.infer<typeof NativeHealthSchema>;

/**
 * Whether the engine's frame gate is built from this Mac's policy/telegrams.json: its list is the
 * first 12 hex digits of the Mac's SHA-256 and its own check holds. Fails closed: a gate not
 * reported, a list not reported, or a Mac that could not read its own file is a mismatch.
 */
export function gateMatches(gate: NativeHealth["gate"], macTelegramsSha256: string | null | undefined): boolean {
  if (!gate || !gate.matches || !gate.list || !macTelegramsSha256) return false;
  return gate.list.toLowerCase() === macTelegramsSha256.slice(0, 12).toLowerCase();
}

/**
 * The variables the child inherits from this process, when set. Nothing else is passed on, so a
 * DYLD_INSERT_LIBRARIES, LD_PRELOAD, KLINE_LIB or a setting of the watch server (watch/server/) here never reaches the engine.
 */
export const CHILD_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;

export type SpawnFn = (command: string, args: string[], options: SpawnOptions & { env: NodeJS.ProcessEnv }) => ChildProcess;

export interface NativeClientOptions {
  /** The ediabasd executable. */
  binary: string;
  /** Passed as `--config`; absent means ediabasd's own XDG default. */
  configPath?: string | undefined;
  /**
   * Added to the child's environment after CHILD_ENV_KEYS. The MCP server passes none;
   * tools/car-compare.ts passes DOTNET_ROOT to run the .NET reference engine.
   */
  env?: Record<string, string> | undefined;
  /** For tests. */
  spawn?: SpawnFn | undefined;
  /** How long one request may take before the child is killed; default NATIVE_REQUEST_TIMEOUT_MS (90 s), the engine's worst case and a margin. */
  requestTimeoutMs?: number | undefined;
  /** How long a request may wait for the ones before it before it is ediabas_busy; default 120 s, as the VM client's. */
  queueWaitMs?: number | undefined;
  /** A config error (config.ts backendError): no child is ever started, and every request fails with config_error and this text. */
  configError?: string | undefined;
  /**
   * The job engine's: called when this Mac must latch the bridge (macLatch.ts): a job or jobs
   * answered frame_refused, a job or jobs request lost to the child (the timeout's kill, an exit
   * or a signal), or the child exiting with code 3 (stuck) at any time.
   */
  onLatch?: ((e: MacLatchEvent) => void) | undefined;
  /** With onLatch: the sentence ediabas_request_lost ends with once this Mac has latched for it (engineRequestLost). */
  latchedHint?: (() => string) | undefined;
  /**
   * With onLatch: this Mac's own latch that no engine reads (held in memory, or written where the
   * engine no longer looks), as the frame_refused text, else null. Checked just before a job or
   * jobs request is written, so a call that passed the server's preflight before the latch was set
   * still sends nothing.
   */
  latched?: (() => string | null) | undefined;
  /**
   * Asked before every start of a child, a restart included (enginePin.ts): a message refuses the
   * start with engine_unavailable and that message, and nothing is spawned; null lets it start.
   */
  verifyBinary?: (() => string | null) | undefined;
  /**
   * The Mac's own check of what the engine says it sent (sentCheck.ts), asked for every job or
   * jobs answer, ok or not, before it becomes the call's result or error: an error it returns is
   * thrown in place of either. `sent` is the answer's top-level record (undefined when absent);
   * `ecu`/`job` are the job request's names, null for jobs; `target` names the request for a log.
   */
  checkSent?:
    | ((a: { method: "job" | "jobs"; target: string; ecu: string | null; job: string | null; ok: boolean; result: unknown; sent: unknown }) => BridgeError | null)
    | undefined;
  /**
   * With checkSent: the sentence that says the bridge has stopped and how it is cleared
   * (macLatch.ts bridgeStoppedSentence), for the error of a check that throws.
   */
  checkStopped?: (() => string) | undefined;
  /**
   * Run before the first job or jobs line written to each child, a child started after an exit or
   * a kill included, with that child's newest health answer (asked then, when it has answered
   * none; no other request is added). A throw refuses the request: nothing is written, and the
   * next job on that child is checked again. The server passes the checks its own pre-flight
   * applies to every health (engineHealth.ts checkEngineHealth), so a child replaced in the middle of a
   * call runs no job its pre-flight would have refused.
   */
  onFreshChild?: ((h: NativeHealth) => void) | undefined;
  /**
   * Run just before every job or jobs line is written, after every other check. A throw refuses
   * the request: nothing is written. The server refuses here once the MCP client has cancelled the
   * call (engineHealth.ts callCancelledCheck), so no car tool writes a job after a cancel; a request
   * already written always runs to its answer.
   */
  beforeJobWrite?: (() => void) | undefined;
  log: (m: string) => void;
}

const ANSWER = z.object({
  id: z.unknown(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }).nullable().optional(),
  sent: z.unknown().optional(),
});
type Answer = z.infer<typeof ANSWER>;

const STDERR_KEEP = 2048;
/** How long an exited child's stderr may take to close before the request is failed without it. */
const STDERR_CLOSE_WAIT_MS = 250;

/**
 * The Zig engine's worst case for one request (ediabasd/src): a budget of at most
 * `max_job_timeout_limit` seconds for the whole request (config.zig), then `break_grace_ms` for a
 * job broken off at its limit (service/service.zig), then `ende_grace_ms` for the SGBD's ENDE, run
 * once at the request's end (service/engine_runner.zig). test/engineTimeout.test.ts reads the three
 * from the engine's source. The .NET engine has the same limit and grace, and no bound on ENDE.
 */
export const ENGINE_MAX_JOB_SECONDS = 60;
export const ENGINE_BREAK_GRACE_MS = 10_000;
export const ENGINE_ENDE_GRACE_MS = 10_000;
/** What lies outside the engine's budget: reading the line, its latch and gate checks, the answer and the audit line. */
export const NATIVE_TIMEOUT_MARGIN_MS = 10_000;
/**
 * How long the Mac waits for one answer before it kills the child (SIGKILL; a request that runs a
 * job is then ediabas_request_lost): 90 s, so every answer the engine can give arrives, a stuck
 * one's included (it answers, then exits 3). The stdio protocol has no cancel: the Mac cannot ask
 * for a break, only kill. Longer than the VM client's 75 s, whose agent has no ENDE grace.
 */
export const NATIVE_REQUEST_TIMEOUT_MS = ENGINE_MAX_JOB_SECONDS * 1000 + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS + NATIVE_TIMEOUT_MARGIN_MS;
/** How long a request may wait behind the ones before it before it is ediabas_busy, as the VM client's: longer than one whole request. */
export const NATIVE_QUEUE_WAIT_MS = 120_000;

interface Child {
  proc: ChildProcess;
  /** The answer for the request in flight, by id. */
  waiting: Map<number, (a: Answer) => void>;
  /** Settles (never rejects) when the child exits or fails; says why. */
  gone: Promise<string>;
  /** The tail of what the child has written on stderr since the request in flight was sent. */
  stderr: string;
  /**
   * The job or jobs request in flight, else the last one this child answered: an engine whose job
   * went stuck answers it, then exits 3. Null before any.
   */
  lastJob: { ecu: string | null; job: string | null } | null;
  /** The job or jobs request written and not yet answered; null otherwise. A kill while it is set loses it (latched). */
  inFlight: { ecu: string | null; job: string | null } | null;
  /** The newest health this child answered; null before any. */
  health: NativeHealth | null;
  /** onFreshChild has passed for this child: its job lines need no further check. */
  checked: boolean;
}

/** Why a request after close() gets no engine. */
const CLOSED = "the MCP server is shutting down";

export class NativeClient implements EdiabasBackend {
  private readonly opts: NativeClientOptions;
  private readonly spawnFn: SpawnFn;
  private readonly requestTimeoutMs: number;
  private readonly queueWaitMs: number;
  private child: Child | null = null;
  /** close() has run: no child is started after it. */
  private closed = false;
  private nextId = 1;
  /** Settles when the last queued request has finished. */
  private tail: Promise<void> = Promise.resolve();

  constructor(opts: NativeClientOptions) {
    this.opts = opts;
    this.spawnFn = opts.spawn ?? ((c, a, o) => nodeSpawn(c, a, o));
    this.requestTimeoutMs = opts.requestTimeoutMs ?? NATIVE_REQUEST_TIMEOUT_MS;
    this.queueWaitMs = opts.queueWaitMs ?? NATIVE_QUEUE_WAIT_MS;
  }

  health(): Promise<NativeHealth> {
    return this.request("health", {}, NativeHealthSchema, false);
  }

  listEcus(filter?: string): Promise<EcuList> {
    return this.request("ecus", filter === undefined ? {} : { filter }, EcusSchema, false);
  }

  describeJobs(q: { ecu: string; filter?: string | undefined; comments?: boolean | undefined }): Promise<DescribeList> {
    return this.request("describe", defined(q), DescribeListSchema, false);
  }

  describeJob(q: { ecu: string; job: string }): Promise<DescribeJob> {
    return this.request("describe", defined(q), DescribeJobSchema, false);
  }

  /**
   * describeFile: the engine reads the SGBD file offline. `detail` puts each job's arguments and
   * results in the list, as the agent's does; an engine from before it answers `bad_request`, as
   * an agent before 0.12.0 does, so a caller asks again without.
   */
  describeFileJobs(q: { ecu: string; filter?: string | undefined; detail?: boolean | undefined; code?: boolean | undefined }): Promise<DescribeFileList> {
    const { detail, code, ...rest } = q;
    return this.request("describeFile", { ...defined(rest), ...(detail ? { detail: true } : {}), ...(code ? { code: true } : {}) }, DescribeFileListSchema, false);
  }

  describeFileJob(q: { ecu: string; job: string }): Promise<DescribeFileJob> {
    return this.request("describeFile", { ...defined(q), code: true }, DescribeFileJobSchema, false);
  }

  describeFileTable(q: { ecu: string; table: string; filter?: string | undefined }): Promise<FileTable> {
    return this.request("describeFile", defined(q), FileTableSchema, false);
  }

  runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }, atWrite?: AtWrite): Promise<JobResult> {
    return this.request("job", defined(body), JobResultSchema, true, atWrite);
  }

  /**
   * Each item's error gets its text here, worded for the native engine as a whole request's is,
   * so the formatters show it as it is rather than in the VM's words.
   */
  async runJobs(items: JobRequest[], timeoutSeconds?: number, atWrite?: AtWrite): Promise<JobsResponse> {
    const params = {
      items: items.map(defined),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    };
    const r = await this.request("jobs", params, JobsResponseSchema, true, atWrite);
    if (r.items.length !== items.length) throw engineAnswerUnreadable("jobs");
    return {
      ...r,
      items: r.items.map((it) => (it.error ? { ...it, error: { ...it.error, text: engineItemErrorText(it.error.code, it.error.message, it.error.details) } } : it)),
    };
  }

  /** Stops the child, if any, for good: a later request, or one still waiting for its child to start, starts none. */
  close(): void {
    this.closed = true;
    const c = this.child;
    this.child = null;
    if (c) {
      // A job in flight is lost to this kill (the server shutting down, as when Claude quits). The
      // latch is written now, synchronously: the process may exit before the child's exit is seen.
      this.latchLost(c);
      c.proc.kill("SIGKILL");
    }
  }

  /**
   * checkSent, which must never let an answer through unjudged: a check that throws is a record
   * this Mac cannot use, so it latches (mac, no_record) and fails the request as such. A latch
   * that throws too still fails the request, with a text that does not claim the bridge stopped;
   * the next one then rests on the engine's own latch.
   */
  private checkSentOrLatch(a: Parameters<NonNullable<NativeClientOptions["checkSent"]>>[0]): BridgeError | null {
    try {
      return this.opts.checkSent?.(a) ?? null;
    } catch (err) {
      const detail = cleanText(err instanceof Error ? err.message : String(err), 200) || "no detail";
      this.opts.log(`ediabasd: the Mac's check of what it sent threw (${detail}); latching`);
      const why = `the record cannot be read: the check failed: ${detail}`;
      try {
        this.opts.onLatch?.({ what: "mac", reason: "no_record", ecu: a.ecu, job: a.job });
      } catch (latchErr) {
        this.opts.log(`ediabasd: the latch after that failed too (${cleanText(latchErr instanceof Error ? latchErr.message : String(latchErr), 200)})`);
        return sentRecordUnusableUnlatched(why);
      }
      return sentRecordUnusable(why, this.opts.checkStopped?.() ?? "The bridge has stopped.");
    }
  }

  /** The job or jobs request in flight on `child`, if any, is lost: latched once (request_lost). */
  private latchLost(child: Child): void {
    const lost = child.inFlight;
    if (lost === null || this.opts.onLatch === undefined) return;
    child.inFlight = null;
    this.opts.onLatch({ what: "mac", reason: "request_lost", ...lost });
  }

  /**
   * FIFO: each request waits for every request queued before it. One that waits longer than the
   * limit is answered `ediabas_busy` and never sent, and the next still waits for the ones before
   * it. The request timeout starts in send, so time spent waiting here does not count against it.
   */
  private async request<T>(method: string, params: object, schema: z.ZodType<T>, runsJob: boolean, atWrite?: AtWrite): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.tail = before.then(() => mine);
    let timer: NodeJS.Timeout | undefined;
    const turn = await Promise.race([
      before.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), this.queueWaitMs))),
    ]);
    clearTimeout(timer);
    if (!turn) {
      release();
      this.opts.log(`ediabasd ${method} waited too long behind another request and was not sent`);
      throw ediabasBusy();
    }
    try {
      return await this.send(method, params, schema, runsJob, atWrite);
    } finally {
      release();
    }
  }

  private async send<T>(method: string, params: object, schema: z.ZodType<T>, runsJob: boolean, atWrite?: AtWrite): Promise<T> {
    const child = await this.ensureChild();
    if (runsJob && this.opts.onFreshChild !== undefined && !child.checked) {
      // This Mac's own latch first, so a request it refuses keeps that text (checked again before the write).
      const held = this.opts.latched?.() ?? null;
      if (held !== null) throw new BridgeError("frame_refused", held);
      // Within this request's turn, on the child the job would go to: nothing else is sent between.
      const h = child.health ?? (await this.exchange(child, "health", {}, NativeHealthSchema, false));
      try {
        this.opts.onFreshChild(h);
      } catch (e) {
        this.opts.log(`ediabasd ${method}: not sent: the health check of this engine before its first job refused it (${e instanceof BridgeError ? e.code : "error"})`);
        throw e;
      }
      child.checked = true;
    }
    return this.exchange(child, method, params, schema, runsJob, atWrite);
  }

  /** One request and its answer on `child`. */
  private async exchange<T>(child: Child, method: string, params: object, schema: z.ZodType<T>, runsJob: boolean, atWrite?: AtWrite): Promise<T> {
    const id = this.nextId++;
    const what = method === "describe" || method === "job" ? `${method} ${describeTarget(params)}` : method;

    let timer: NodeJS.Timeout | undefined;
    const answered = new Promise<Answer>((resolve) => child.waiting.set(id, resolve));
    const timedOut = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), this.requestTimeoutMs)));
    try {
      // What the child said for an earlier request is not why this one fails.
      child.stderr = "";
      let line = params;
      if (runsJob) {
        const held = this.opts.latched?.() ?? null;
        if (held !== null) throw new BridgeError("frame_refused", held);
        // The caller's limits first: beforeJobWrite takes what it lets through as written.
        const limits = atWrite?.();
        if (limits !== undefined) {
          if ("stop" in limits) throw new StoppedAtWrite(limits.stop);
          if (limits.startWithinSeconds !== undefined && method === "jobs") line = { ...params, startWithinSeconds: startLimit(limits.startWithinSeconds) };
        }
        this.opts.beforeJobWrite?.();
        child.lastJob = child.inFlight = jobNames(method, params);
      }
      child.proc.stdin?.write(`${JSON.stringify({ id, method, params: line })}\n`);
      const outcome = await Promise.race([answered, child.gone, timedOut]);
      if (typeof outcome === "object") child.inFlight = null;
      if (outcome === "timeout" || typeof outcome === "string") {
        const why = outcome === "timeout" ? `no answer within ${Math.round(this.requestTimeoutMs / 1000)} s` : outcome;
        this.opts.log(`ediabasd ${what} failed: ${why}${child.stderr ? `; stderr: ${child.stderr.slice(-300)}` : ""}`);
        this.drop(child);
        if (runsJob) {
          // What reached the car is unknown: latched, as the engine's own refusal would be.
          // close() may have latched it already, as it killed the child.
          if (this.opts.onLatch === undefined) throw engineRequestLost();
          this.latchLost(child);
          throw engineRequestLost(this.opts.latchedHint?.());
        }
        // A child that exited before answering (a config error exits 78) said why on stderr.
        throw engineUnavailable(this.opts.binary, why, outcome === "timeout" ? undefined : lastLine(child.stderr));
      }
      if (runsJob && this.opts.checkSent !== undefined) {
        // First, so a finding (the more specific latch) is what is kept, and replaces the answer.
        const names = jobNames(method, params);
        const target = method === "job" ? describeTarget(params) : "jobs";
        const finding = this.checkSentOrLatch({ method: method === "job" ? "job" : "jobs", target, ...names, ok: outcome.ok, result: outcome.result, sent: outcome.sent });
        if (finding !== null) {
          this.opts.log(`ediabasd ${what}: the Mac's check of what it sent failed the request (${finding.code})`);
          throw finding;
        }
      }
      if (!outcome.ok) {
        const err = outcome.error;
        if (runsJob && err?.code === "frame_refused") this.opts.onLatch?.({ what: "mac", reason: "frame_refused", ...jobNames(method, params) });
        throw engineError(err?.code, err?.message, err?.details, method === "job" || method === "jobs");
      }
      const parsed = schema.safeParse(outcome.result);
      if (!parsed.success) {
        this.opts.log(`ediabasd ${what} failed: response does not match the contract`);
        // An answer to a job means the job ran: its result is lost, and it must not be asked again.
        throw runsJob ? engineAnswerUnreadable(what) : engineBadResponse(what);
      }
      if (method === "health") child.health = parsed.data as NativeHealth;
      return parsed.data;
    } finally {
      clearTimeout(timer);
      child.waiting.delete(id);
      // Whatever ended this request, nothing of it is in flight any more.
      child.inFlight = null;
    }
  }

  /** The running child, or a new one once it has started. Nothing is written before then. */
  private ensureChild(): Promise<Child> {
    if (this.opts.configError !== undefined) return Promise.reject(configError(this.opts.configError));
    if (this.child) return Promise.resolve(this.child);
    if (this.closed) return Promise.reject(engineUnavailable(this.opts.binary, CLOSED));
    const refused = this.opts.verifyBinary?.() ?? null;
    if (refused !== null) return Promise.reject(enginePinMismatch(refused));
    const binary = this.opts.binary;
    const args = ["serve", ...(this.opts.configPath ? ["--config", this.opts.configPath] : [])];
    let proc: ChildProcess;
    try {
      proc = this.spawnFn(binary, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv(this.opts.env) });
    } catch (e) {
      return Promise.reject(engineUnavailable(binary, e instanceof Error ? e.message : String(e)));
    }

    let markGone!: (why: string) => void;
    const child: Child = { proc, waiting: new Map(), gone: new Promise<string>((r) => (markGone = r)), stderr: "", lastJob: null, inFlight: null, health: null, checked: false };

    createInterface({ input: proc.stdout! }).on("line", (line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.opts.log(`ediabasd wrote a line that is not JSON: ${line.slice(0, 200)}`);
        return;
      }
      const a = ANSWER.safeParse(parsed);
      if (!a.success || typeof a.data.id !== "number") {
        this.opts.log(`ediabasd wrote a line that is not an answer: ${line.slice(0, 200)}`);
        return;
      }
      child.waiting.get(a.data.id)?.(a.data);
    });
    proc.stderr?.on("data", (d: Buffer) => {
      child.stderr = (child.stderr + d.toString("utf8")).slice(-STDERR_KEEP);
    });
    proc.stdin?.on("error", () => {
      // EPIPE when the child has gone; its exit settles the request.
    });
    proc.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      // Exit 3: a job went stuck (the engine answers it, then exits); before the request's own end.
      if (code === 3) this.opts.onLatch?.({ what: "mac", reason: "stuck_exit", ecu: child.lastJob?.ecu ?? null, job: child.lastJob?.job ?? null });
      const why = signal ? `ediabasd was stopped (${signal})` : `ediabasd exited with code ${code}`;
      // "exit" can come before the last of stderr has been read: wait for the stream to close,
      // briefly, so that what the child said last is in child.stderr.
      const err = proc.stderr;
      if (!err || err.readableEnded || err.destroyed) return markGone(why);
      const timer = setTimeout(() => markGone(why), STDERR_CLOSE_WAIT_MS);
      timer.unref();
      err.once("close", () => {
        clearTimeout(timer);
        markGone(why);
      });
    });

    return new Promise<Child>((resolve, reject) => {
      proc.once("spawn", () => {
        // close() ran while it was starting: it never takes a request.
        if (this.closed) {
          proc.kill("SIGKILL");
          reject(engineUnavailable(binary, CLOSED));
          return;
        }
        this.child = child;
        resolve(child);
      });
      proc.once("error", (e) => {
        markGone(`ediabasd failed: ${e.message}`);
        if (this.child === child) this.child = null;
        reject(engineUnavailable(binary, e.message));
      });
    });
  }

  private drop(child: Child): void {
    if (this.child === child) this.child = null;
    child.proc.kill("SIGKILL");
  }
}

/** CHILD_ENV_KEYS from this process's environment as it is now, those that are set, then `extra`. */
function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of CHILD_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}

/** The object without its undefined members, so they are not sent as nulls or at all. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/**
 * A jobs request's `startWithinSeconds`: the engine starts no item later than this many seconds
 * after the request began; one not started comes back ok: false with code not_run (docs/api.md, "jobs").
 */
function startLimit(seconds: number): number {
  if (Number.isInteger(seconds) && seconds >= 1) return seconds;
  throw invalidArguments(`startWithinSeconds must be a whole number of at least 1 (got ${String(seconds)}). Nothing was sent.`);
}

/** The last line of `text` that is not blank, or undefined. */
function lastLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines[lines.length - 1];
}

/** A job request's ECU and job names, for a latch; null for a jobs batch (S2). */
function jobNames(method: string, params: unknown): { ecu: string | null; job: string | null } {
  const p = (method === "job" ? params : {}) as { ecu?: unknown; job?: unknown };
  return { ecu: typeof p.ecu === "string" ? p.ecu : null, job: typeof p.job === "string" ? p.job : null };
}

function describeTarget(params: unknown): string {
  const p = params as { ecu?: unknown; job?: unknown };
  return [p.ecu, p.job].filter((x) => typeof x === "string").join(" ");
}
