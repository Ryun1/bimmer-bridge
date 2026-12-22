import type { BatchItem, JobResult } from "./apiTypes.js";
import { StoppedAtWrite, type AtWrite, type JobPort, type JobRequest } from "./backend.js";
import type { CallState } from "./callState.js";
import { FINAL_CODES } from "./carLoop.js";
import type { CarSession } from "./carSession.js";
import { BridgeError, engineAnswerUnreadable, notSentAfterFinal } from "./errors.js";
import type { KeepAwake } from "./keepAwake.js";
import { checkAll, type PolicyGuard } from "./policy.js";
import type { Reading } from "./readings.js";
import type { SessionLog } from "./sessionLog.js";

/**
 * The only way a tool sends a job to the car. A `CarCall` lives for one tool call; it sends only
 * jobs it has admitted itself (the job policy, the engine's health, the pre-flight), so a tool that
 * forgets a check does not compile. It also does what follows a send, so no tool can forget that
 * either: the car session, the stored read, and the first final-class error, after which it sends
 * nothing more.
 */

/**
 * A job that passed the checks. The private field makes the type nominal: an object literal, or a
 * spread of an admitted job with another ECU or job in it, is not one. Only this file makes them
 * (the class is not exported), and each CarCall sends only its own.
 */
class AdmittedJob {
  readonly #admitted = true;
  readonly ecu: string;
  readonly job: string;
  readonly args: string | undefined;
  readonly results: string | undefined;

  constructor(r: JobRequest) {
    this.ecu = r.ecu;
    this.job = r.job;
    this.args = r.args;
    this.results = r.results;
    Object.freeze(this);
  }
}
export type Admitted = AdmittedJob;

export interface SendOptions {
  /** Seconds each job may run (the engine clamps it); default the engine's setting. */
  timeoutSeconds?: number | undefined;
  /** The request's own limits, asked as its line is written (backend.ts AtWrite): a stop throws StoppedAtWrite. */
  atWrite?: AtWrite | undefined;
  /** false: the read is not stored now; the caller stores the one that counts (`keep`). Default true. */
  store?: boolean | undefined;
}

export interface CarCall {
  /**
   * The engine's health check alone, for a call that must be refused by it before it can say which
   * jobs it sends. `admit` asks for it itself.
   */
  ready(): Promise<void>;
  /**
   * The job policy on every item, then the engine's health, then the pre-flight. Throws the
   * refusal; nothing is sent. One job per item, in order; `warnings` are the pre-flight's lines, to
   * print first.
   */
  admit(items: readonly JobRequest[]): Promise<{ jobs: Admitted[]; warnings: string[] }>;
  /**
   * The module loops' form: a job that would latch is refused alone (the pre-flight's detail). One
   * answer per item, in order. Throws when the policy refuses an item: the loops ask it first, in
   * their own words. The health is asked once for the whole call.
   */
  admitEach(items: readonly JobRequest[]): Promise<({ job: Admitted; warning?: string | undefined } | { wouldLatch: string })[]>;
  /**
   * Admitted jobs with other arguments: the policy judges them again; the health and the pre-flight,
   * which do not look at arguments, stand.
   */
  withArgs(items: readonly { job: Admitted; args: string }[]): Admitted[];
  /** One job; throws the engine's error, or StoppedAtWrite. */
  runJob(job: Admitted, o?: SendOptions): Promise<JobResult>;
  /** The jobs as one engine request: one item per job, in order. Throws when the request fails as a whole, or StoppedAtWrite. */
  runJobs(jobs: readonly Admitted[], o?: SendOptions): Promise<BatchItem[]>;
  /** Stores a read sent with `store: false`. */
  keep(job: Admitted, r: JobResult): void;
  /** The read a result of this call was stored as; undefined when it was not stored. */
  kept(r: JobResult): Reading | undefined;
  /** The first final-class code a request of this call ended with, else null. */
  finalCode(): string | null;
  /** A code that only the caller's own rule makes final (a module run's rejected batch): as one CarCall saw itself. */
  noteFinal(code: string): void;
}

/** The checks behind `admit` (engineGuard.ts). */
export interface SendGuard {
  /** The health check of a call that sends jobs; its notices go to the call. Throws the refusal. */
  health(call: CallState): Promise<void>;
  /** The pre-flight of a whole request: throws job_would_latch, or returns the warning lines. */
  preflight(items: readonly JobRequest[]): Promise<string[]>;
  /** The pre-flight of one job; its warning names the job. Never throws. */
  preflightOne(item: JobRequest): Promise<{ wouldLatch: string } | { warning: string | null }>;
}

export interface CarCallDeps {
  port: JobPort;
  policy: PolicyGuard;
  guard: SendGuard;
  session: Pick<CarSession, "record" | "isCarEcu" | "startedAt">;
  snapshots: Pick<SessionLog, "record">;
  /** Held awake while a car session is open; default none. */
  keepAwake?: Pick<KeepAwake, "touch"> | undefined;
}

export function createCarCall(d: CarCallDeps, call: CallState): CarCall {
  /** The jobs this call admitted: a job another call admitted (whose checks are of another moment) is not sent. */
  const mine = new WeakSet<Admitted>();
  const stored = new WeakMap<JobResult, Reading>();
  let healthy = false;

  const health = async () => {
    // A check that fails takes back an earlier one.
    healthy = false;
    await d.guard.health(call);
    healthy = true;
  };
  const take = (job: Admitted): Admitted => (mine.add(job), job);
  /** The job as it goes to the engine: exactly what was admitted. */
  const body = (job: Admitted): JobRequest => {
    if (!mine.has(job)) throw new Error("a job this call did not admit was not sent");
    return { ecu: job.ecu, job: job.job, args: job.args, results: job.results };
  };
  const refuseAfterFinal = () => {
    if (call.finalCode !== null) throw notSentAfterFinal(call.finalCode);
  };
  const note = (code: string | undefined) => {
    if (code !== undefined && FINAL_CODES.has(code)) call.finalCode ??= code;
  };
  /** The car session, then the stored read: the first read of a session finds it open. */
  const ran = (req: JobRequest, r: JobResult, o: SendOptions) => {
    d.session.record(req.ecu);
    // An interface read (TMODE/UTILITY) or an offline decoder does not open or extend a session.
    if (d.session.isCarEcu(req.ecu)) d.keepAwake?.touch();
    if (o.store !== false) store(req, r);
  };
  const store = (req: JobRequest, r: JobResult) => {
    const start = d.session.startedAt();
    if (start !== null && d.session.isCarEcu(req.ecu)) {
      const reading = d.snapshots.record(start, req, r);
      if (reading) stored.set(r, reading);
    }
  };
  /**
   * One request; an error that ends it is noted before it is thrown. The final-error stop is asked
   * before it queues and again as it is written, before the caller's own limits: another send of
   * this call may have ended the call while it waited.
   */
  const request = async <T>(o: SendOptions, send: (atWrite: AtWrite) => Promise<T>): Promise<T> => {
    refuseAfterFinal();
    try {
      return await send(() => (call.finalCode !== null ? { stop: notSentAfterFinal(call.finalCode) } : (o.atWrite?.() ?? {})));
    } catch (e) {
      if (e instanceof StoppedAtWrite && e.stop instanceof BridgeError) throw e.stop;
      if (e instanceof BridgeError) note(e.code);
      throw e;
    }
  };

  return {
    ready: health,
    async admit(items) {
      // Copied first: what is checked is what is sent, whatever the caller does with its objects meanwhile.
      const jobs = items.map((i) => new AdmittedJob(i));
      refuseAfterFinal();
      checkAll(d.policy, jobs);
      await health();
      const warnings = await d.guard.preflight(jobs);
      return { jobs: jobs.map(take), warnings };
    },
    async admitEach(items) {
      const jobs = items.map((i) => new AdmittedJob(i));
      refuseAfterFinal();
      checkAll(d.policy, jobs);
      if (!healthy) await health();
      const out: ({ job: Admitted; warning?: string } | { wouldLatch: string })[] = [];
      for (const job of jobs) {
        const v = await d.guard.preflightOne(job);
        out.push("wouldLatch" in v ? v : { job: take(job), ...(v.warning === null ? {} : { warning: v.warning }) });
      }
      return out;
    },
    withArgs(items) {
      const jobs = items.map((i) => new AdmittedJob({ ...body(i.job), args: i.args }));
      checkAll(d.policy, jobs);
      return jobs.map(take);
    },
    async runJob(job, o = {}) {
      const req = body(job);
      const r = await request(o, (atWrite) => d.port.runJob({ ...req, timeoutSeconds: o.timeoutSeconds }, atWrite));
      ran(req, r, o);
      return r;
    },
    async runJobs(jobs, o = {}) {
      const reqs = jobs.map(body);
      const items = await request(o, async (atWrite) => {
        const r = await d.port.runJobs(reqs, o.timeoutSeconds, atWrite);
        // NativeClient checks the count itself; this keeps any other port to the same rule.
        if (r.items.length !== reqs.length) throw engineAnswerUnreadable("jobs");
        return r.items;
      });
      items.forEach((it, i) => {
        if (it.ok && it.result) ran(reqs[i]!, it.result, o);
        // Neither its result nor its error: whether the job ran is not known, as the module loop reads it (carLoop.ts batchSentOf).
        else note((it.ok ? undefined : it.error?.code) ?? engineAnswerUnreadable("jobs").code);
      });
      return items;
    },
    keep: (job, r) => store(body(job), r),
    kept: (r) => stored.get(r),
    finalCode: () => call.finalCode,
    noteFinal: (code) => void (call.finalCode ??= code),
  };
}
