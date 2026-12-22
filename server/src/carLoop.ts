import type { BatchItem, JobResult } from "./apiTypes.js";
import { StoppedAtWrite, type AtWrite } from "./backend.js";
import { BridgeError, cleanText, engineAnswerUnreadable, engineError, errorText, toBridgeError } from "./errors.js";
import { cleanName, jobStatusText, localTime } from "./formatCommon.js";
import type { ExpectedModule } from "./faTrc.js";
import { findKey, isNoAnswerError, isNoSuchJobError } from "./formatEdiabas.js";
import { ENGINE_BREAK_GRACE_MS, ENGINE_ENDE_GRACE_MS } from "./nativeClient.js";
import type { Verdict } from "./preflight.js";
import type { IdentMark, Outcome, SweepState } from "./sweepState.js";

/**
 * The guarded send loop shared by ediabas_sweep and ediabas_census: every request to the car goes
 * through `send` (one job) or `sendBatch` (a group's jobs as one jobs request), which run the
 * pre-flight first and then check the car-session limit and the time budget, once before the
 * request queues and again as its line is written (it may have waited behind another tool's);
 * `gate` reads the battery voltage and stops below the configured level. The voltage a request
 * rests on was read in the same call, so the budget judged at the write bounds its age too.
 */

export type Request = { ecu: string; job: string; args?: string };

/**
 * The pre-flight telegram check of one job, under the config. `would_latch`: the job is not sent.
 * Any other verdict sends it; `warning` (a would-latch job the config lets run) is printed first.
 */
export interface CarLoopPreflight {
  verdict: Verdict;
  detail: string;
  variant: string;
  warning?: string | undefined;
}

export interface CarLoopDeps {
  /** Runs one job, its limits (`atWrite`) asked as it is written; throws BridgeError, or StoppedAtWrite when they stop it. */
  runJob: (req: Request, atWrite: AtWrite<Stop>) => Promise<JobResult>;
  /**
   * Runs the requests as one engine `jobs` request, its limits (`atWrite`) asked as it is written:
   * no item starts later than the `startWithinSeconds` they give after the request began. One item
   * per request, in order; throws BridgeError for a whole-request failure, StoppedAtWrite when the
   * limits stop it.
   */
  runJobs: (reqs: Request[], o: { atWrite: AtWrite<Stop> }) => Promise<BatchItem[]>;
  /** null = allowed, else the rule that refuses it. */
  allowed: (req: Request) => string | null;
  /** The pre-flight of one job (ECU and job name; the arguments do not change it). Never throws. */
  preflight: (req: { ecu: string; job: string }) => Promise<CarLoopPreflight>;
  now: () => number;
  sessionStartedAt: () => number | null;
  stopBelowVolts: number;
  /** The MCP client's cancel of this call: once aborted, the loop sends nothing more (a request already written finishes). */
  signal?: AbortSignal | undefined;
}

/** How the loop's messages name the run and its tool (default: the sweep). */
export interface LoopWords {
  /** "sweep", "census". */
  noun: string;
  /** "ediabas_sweep", "ediabas_census". */
  tool: string;
}

export const SWEEP_WORDS: LoopWords = { noun: "sweep", tool: "ediabas_sweep" };

export interface CarLoopOptions {
  /** The run's name in the messages; default SWEEP_WORDS. */
  words?: LoopWords;
  budgetSeconds: number;
  /** When the handler started (ms); the budget runs from here. */
  startedAt: number;
  /**
   * Each request is counted at this worst case against the budget; against the car-session limit
   * at this plus the engine's break and ENDE graces, the longest the request can keep the car busy.
   */
  jobTimeoutSeconds: number;
  /** No request is sent that would take the car session past this. */
  sessionLimitMs: number;
}

export interface Stop {
  reason: string;
  final: boolean;
  advice: string;
  /** How codes left undetailed by this stop are labelled. */
  label: string;
}

/** `latched`: the pre-flight says the job would latch the agent's telegram gate; it was not sent (the detail). */
export type Sent = { stop: Stop } | { latched: string } | { result: JobResult } | { error: BridgeError };

/**
 * One item of a batch (CarLoop.sendBatch), in request order. `latched`: left out of the request
 * (the pre-flight's detail); `notRun`: the engine did not start it before the request's start
 * limit, or stopped it (the engine's text); it did not run.
 */
export type BatchSent = { latched: string } | { result: JobResult } | { error: BridgeError } | { notRun: string };

export interface CarLoop {
  /** The stop that the next request would trigger, or null. */
  check(): Stop | null;
  /** Every request to the car goes through here: the pre-flight, then `check`, then the job, `check` asked again as it is written. */
  send(req: Request): Promise<Sent>;
  /**
   * Several jobs as one engine request: the pre-flight of every item first (a would-latch item is
   * `latched` and left out), then `check`, then one `runJobs`, whose limits are judged again as it
   * is written: its items start no later than a single request could have started then
   * (startWithinSeconds), or `check`'s stop and nothing is sent. With nothing left to send it sends
   * nothing and returns the items. `error`: the whole request failed (a cancel is the cancel stop;
   * `bad_request` counts as a final code, BATCH_FINAL_CODES); `latched`, one per request, the
   * pre-flight's detail of an item left out as would-latch, else null.
   */
  sendBatch(reqs: Request[]): Promise<{ stop: Stop } | { error: BridgeError; latched: (string | null)[] } | { items: BatchSent[] }>;
  /** A later voltage gate's refusal by the job policy, as its stop; null when the voltage read is allowed. */
  voltageRefused(): Stop | null;
  /** A later voltage gate's judgement of a voltage read sent as a batch's item: its stop, or null (read and fine; its line is printed). */
  judgeVoltage(out: Exclude<BatchSent, { notRun: string }>): Stop | null;
  /**
   * The voltage gate. At the first gate a refusal or a failed read throws (a final-class failure
   * calls `onFinal` with its reason first); later ones stop. null: the voltage was read and is fine.
   */
  gate(first: boolean, onFinal: (reason: string) => void): Promise<Stop | null>;
  /** Lines to print: the voltage reads and the pre-flight warnings. */
  lines: string[];
  /** Every successful read, the voltage reads included. */
  reads: JobResult[];
  /** errorStop in this loop's words. */
  errorStop(e: BridgeError, req: Request): Stop | null;
  /**
   * errorStop in this loop's words for a whole batch, named by `what` (e.g. `M1, M2 FS_LESEN`); a
   * batch the engine rejects as malformed (`bad_request`) is a final stop too (batchBadRequestStop).
   */
  errorStopFor(e: BridgeError, what: string): Stop | null;
  /**
   * The code of the first request through `send` or `sendBatch` that failed with a final-class
   * error (FINAL_CODES; for a whole batch also BATCH_FINAL_CODES), else null.
   */
  firstFinalCode(): string | null;
}

/**
 * After one of these, the sweep stops for good: it must be restarted once the cause is dealt with.
 * The engine's internal_error is left out on purpose: every job or jobs answer, an engine error
 * included, passes this Mac's check of what the engine sent first (nativeClient.ts
 * checkSentOrLatch), so an engine that failed mid-job without a whole record of what it sent
 * becomes telegram_check_unavailable, final and latched. An internal_error that gets past it came
 * with a whole record whose every frame this Mac's rule allows; its text tells Claude not to
 * repeat the job unless the user asks.
 */
export const FINAL_CODES: ReadonlySet<string> = new Set([
  "telegram_not_allowed",
  "telegram_check_unavailable",
  "ediabas_unavailable",
  "cable_in_use",
  "ediabas_request_lost",
  "job_timeout",
  // Native: the engine's frame gate refused a telegram and has latched until the owner clears it.
  "frame_refused",
]);

/**
 * These mean the request never reached the car (the engine's or this Mac's side): the sweep
 * stops, not final, and the module stays to do.
 */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "ediabas_busy",
  "policy_mismatch",
  "policy_unavailable",
  "config_error",
  // EDIABAS could not open the interface (IFH-0018): nothing went out on the cable.
  "cable_not_found",
  // Native: the engine could not start, its gate is not this Mac's, the cable could not be opened,
  // or a group file now answers as another variant (the job was not run; the same call again runs it).
  "engine_unavailable",
  "gate_mismatch",
  "cable_unsupported",
  "cable_permission",
  "variant_changed",
]);

/**
 * A whole batch the engine rejects as malformed: `bad_request`, as from an engine older than this
 * server that does not know a parameter of `jobs` (startWithinSeconds). Nothing ran, but the next
 * request would be rejected the same way, and marking every module error would end the run as
 * done with nothing read: it stops the module loop for good (batchBadRequestStop). Only for a
 * whole batch in the module loop: a single job's, or one item's, bad_request is unchanged, and
 * FINAL_CODES (used by server.ts and vehicleOrder.ts for single requests) does not hold it.
 */
const BAD_REQUEST = "bad_request";
export const BATCH_FINAL_CODES: ReadonlySet<string> = new Set([BAD_REQUEST]);

const callAgain = (w: LoopWords) => `call ${w.tool} again.`;

/** The stop on the time budget: check()'s, and a batch item the engine did not start before the start limit (not_run). */
export const budgetStop = (w: LoopWords): Stop => ({ reason: "time budget", final: false, advice: callAgain(w), label: "budget" });

/** The engine's code for an item of a jobs request that it did not start, or stopped (docs/api.md "jobs"). */
const NOT_RUN = "not_run";

/**
 * The stop for the client's cancel, one for both ways it is seen: the loop's own check between
 * requests, and the engine's refusal of a request whose line was not yet written when the cancel
 * came (code `cancelled`, NativeClient beforeJobWrite: it waited in the queue or for a fresh
 * engine's health). Either way that request did not reach the car: not final, its module stays to
 * do, and the stop is saved so the next call goes on from it.
 */
const cancelStop = (w: LoopWords): Stop => ({ reason: "the client cancelled this call", final: false, advice: callAgain(w), label: "cancelled" });

/** The code of NativeClient's refusal of a job line after the client's cancel (errors.ts callCancelled). */
const CANCELLED = "cancelled";
const IGNITION_OFF = "ignition off; resume another day or after charging.";
const restartAdvice = (w: LoopWords) => `final: the ${w.noun} must be restarted (restart: true) once the cause is dealt with.`;

export const VOLTAGE: Request = { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE" };
const VOLT_FIELD = "STAT_UBATT_IBS_WERT";
const VOLTAGE_NAME = `the battery voltage read (${VOLTAGE.ecu} ${VOLTAGE.job})`;

const up = (s: string) => s.toUpperCase();

const reqName = (req: Request) => `${cleanName(req.ecu)} ${req.job}`;

function finalStop(e: BridgeError, what: string, w: LoopWords): Stop {
  return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${what})`, final: true, advice: restartAdvice(w), label: "stopped" };
}

/** The stop an error forces (final, or not-sent), or null when the loop carries on. */
export function errorStop(e: BridgeError, req: Request, w: LoopWords = SWEEP_WORDS): Stop | null {
  return errorStopFor(e, reqName(req), w);
}

/**
 * The final stop for a batch the engine rejected as `bad_request`: the engine's own bracketed text
 * (it names the parameter), and the advice to update both, then restart.
 */
export function batchBadRequestStop(e: BridgeError, what: string, w: LoopWords = SWEEP_WORDS): Stop {
  return {
    reason: `${errorText(e.code, cleanText(e.message, 300))} (${what})`,
    final: true,
    advice: `final: the engine may be older than this server: update both together, then call ${w.tool} with restart: true.`,
    label: "stopped",
  };
}

/** errorStop for a request named by `what`: one job (`ECU JOB`) or a batch's jobs (`M1, M2 FS_LESEN`). */
export function errorStopFor(e: BridgeError, what: string, w: LoopWords = SWEEP_WORDS): Stop | null {
  if (FINAL_CODES.has(e.code)) return finalStop(e, what, w);
  // Not sent, as NOT_SENT_CODES are, but in the cancel's own words (guardedCarSend turns it into this stop first).
  if (e.code === CANCELLED) return cancelStop(w);
  if (NOT_SENT_CODES.has(e.code)) {
    return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${what}; it did not reach the car)`, final: false, advice: `deal with the cause (bridge_health), then ${callAgain(w)}`, label: "stopped" };
  }
  return null;
}

/**
 * D3: the start limit of a batch sent at `now`, in whole seconds (at least 1): no item starts
 * later than a single request could have started, under the time budget (`jobMs` before its end)
 * and under the car-session limit (`sessionJobMs` before it).
 */
export function startWithinSeconds(now: number, o: { startedAt: number; budgetMs: number; jobMs: number; sessionStartedAt: number; sessionLimitMs: number; sessionJobMs: number }): number {
  const budgetLeft = o.budgetMs - (now - o.startedAt) - o.jobMs;
  const sessionLeft = o.sessionLimitMs - (now - o.sessionStartedAt) - o.sessionJobMs;
  return Math.max(1, Math.floor(Math.min(budgetLeft, sessionLeft) / 1000));
}

/** One item of a jobs answer as the loop sees it: a result, an error (the item's worded text, as a single job's error carries), or not run. */
function batchSentOf(it: BatchItem): BatchSent {
  if (it.ok) return it.result ? { result: it.result } : { error: engineAnswerUnreadable("jobs") };
  if (!it.error) return { error: engineAnswerUnreadable("jobs") };
  const text = it.error.text ?? it.error.message;
  if (it.error.code === NOT_RUN) return { notRun: text };
  const e = new BridgeError(it.error.code, text);
  e.details = it.error.details;
  // The rule a single job's error carries (engineError), from the same details.
  const rule = engineError(it.error.code, it.error.message, it.error.details, true).rule;
  if (rule !== undefined) e.rule = rule;
  return { error: e };
}

/** STAT_UBATT_IBS_WERT from a read that ended OKAY, or null. */
function voltsOf(r: JobResult): number | null {
  if (r.jobStatus !== "OKAY") return null;
  for (const set of r.sets) {
    const key = findKey(set, VOLT_FIELD);
    const v = key === undefined ? undefined : set[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  }
  return null;
}

/**
 * The stop of a request that was not written though its check had passed: its limits (AtWrite) as
 * it was to be written, or the client's cancel while it waited; null for any other failure.
 */
function stopAtWrite(e: unknown, w: LoopWords): Stop | null {
  if (e instanceof StoppedAtWrite) return e.stop as Stop;
  return toBridgeError(e).code === CANCELLED ? cancelStop(w) : null;
}

/** What one guarded send needs: the pre-flight, the run's limits (CarLoop.check), the job, and where a pre-flight warning goes. */
export interface GuardedSendDeps {
  preflight: CarLoopDeps["preflight"];
  runJob: CarLoopDeps["runJob"];
  check: () => Stop | null;
  warn: (req: Request, warning: string) => void;
}

/**
 * The one sequence every car request of a sweep or census goes through, the module loop's and the
 * vehicle order read's (readOrderFirst) alike: the pre-flight of the job (a would-latch job is not
 * sent: its detail), then the run's limits (car session, budget: the stop), asked again as the job
 * is written, then the job (its result, or its error, never thrown). The job policy is checked by
 * each caller before, in its own words; the engine's health once per call, before the first.
 */
export async function guardedCarSend(g: GuardedSendDeps, req: Request, w: LoopWords = SWEEP_WORDS): Promise<Sent> {
  const v = await g.preflight({ ecu: req.ecu, job: req.job });
  if (v.verdict === "would_latch") return { latched: cleanText(v.detail, 300) };
  if (v.warning) g.warn(req, v.warning);
  const s = g.check();
  if (s) return { stop: s };
  try {
    const atWrite = (): ReturnType<AtWrite<Stop>> => {
      const late = g.check();
      return late ? { stop: late } : {};
    };
    return { result: await g.runJob(req, atWrite) };
  } catch (e) {
    const unsent = stopAtWrite(e, w);
    return unsent ? { stop: unsent } : { error: toBridgeError(e) };
  }
}

export function createCarLoop(deps: CarLoopDeps, o: CarLoopOptions): CarLoop {
  const w = o.words ?? SWEEP_WORDS;
  const notStarted = `The ${w.noun} did not start`;
  const budgetMs = o.budgetSeconds * 1000;
  const jobMs = o.jobTimeoutSeconds * 1000;
  const sessionJobMs = jobMs + ENGINE_BREAK_GRACE_MS + ENGINE_ENDE_GRACE_MS;
  const lines: string[] = [];
  const reads: JobResult[] = [];

  /** The stop the next request would trigger, or null; `s` is the car session's start as the caller read it. */
  const stopAt = (s: number | null): Stop | null => {
    // Between requests only: a request already written to the engine is never broken off.
    if (deps.signal?.aborted === true) return cancelStop(w);
    const t = deps.now();
    if (s === null) return { reason: "no car session (no read from the car in the last 5 min)", final: false, advice: `run ediabas_vehicle_status, then ${callAgain(w)}`, label: "no car session" };
    if (t - s + sessionJobMs > o.sessionLimitMs) return { reason: `car session at ${o.sessionLimitMs / 60_000} min`, final: false, advice: IGNITION_OFF, label: "car session limit" };
    if (t - o.startedAt + jobMs > budgetMs) return budgetStop(w);
    return null;
  };
  /**
   * The run's limits now: the stop the next request would trigger, or the start limit of a batch
   * written now. The session's start is read once, so both judge the same value.
   */
  const limits: AtWrite<Stop> = () => {
    const s = deps.sessionStartedAt();
    const stop = stopAt(s);
    if (stop) return { stop };
    if (s === null) throw new Error("unreachable: stopAt stops without a car session");
    return { startWithinSeconds: startWithinSeconds(deps.now(), { startedAt: o.startedAt, budgetMs, jobMs, sessionStartedAt: s, sessionLimitMs: o.sessionLimitMs, sessionJobMs }) };
  };
  const check = (): Stop | null => stopAt(deps.sessionStartedAt());

  // A pre-flight warning is printed once per job: the details of one module share it.
  const warned = new Set<string>();
  const warn = (req: Request, warning: string) => {
    const key = `${up(req.ecu)}:${up(req.job)}`;
    if (warned.has(key)) return;
    warned.add(key);
    lines.push(warning);
  };

  let firstFinal: string | null = null;
  const send = async (req: Request): Promise<Sent> => {
    const out = await guardedCarSend({ preflight: deps.preflight, runJob: deps.runJob, check, warn }, req, w);
    if ("result" in out) reads.push(out.result);
    if ("error" in out && firstFinal === null && FINAL_CODES.has(out.error.code)) firstFinal = out.error.code;
    return out;
  };

  const sendBatch = async (reqs: Request[]): Promise<{ stop: Stop } | { error: BridgeError; latched: (string | null)[] } | { items: BatchSent[] }> => {
    const items: (BatchSent | null)[] = [];
    for (const req of reqs) {
      const v = await deps.preflight({ ecu: req.ecu, job: req.job });
      if (v.verdict === "would_latch") items.push({ latched: cleanText(v.detail, 300) });
      else {
        if (v.warning) warn(req, v.warning);
        items.push(null);
      }
    }
    const toSend = items.flatMap((it, i) => (it === null ? [i] : []));
    if (toSend.length === 0) return { items: items as BatchSent[] };
    const s = check();
    if (s) return { stop: s };
    let answer: BatchItem[];
    try {
      answer = await deps.runJobs(toSend.map((i) => reqs[i]!), { atWrite: limits });
      // The client checks the count itself; this keeps any other runJobs to the same rule.
      if (answer.length !== toSend.length) throw engineAnswerUnreadable("jobs");
    } catch (e) {
      const unsent = stopAtWrite(e, w);
      if (unsent) return { stop: unsent };
      const err = toBridgeError(e);
      if (firstFinal === null && (FINAL_CODES.has(err.code) || BATCH_FINAL_CODES.has(err.code))) firstFinal = err.code;
      return { error: err, latched: items.map((it) => (it !== null && "latched" in it ? it.latched : null)) };
    }
    toSend.forEach((at, i) => {
      const out = batchSentOf(answer[i]!);
      if ("result" in out) reads.push(out.result);
      if ("error" in out && firstFinal === null && FINAL_CODES.has(out.error.code)) firstFinal = out.error.code;
      items[at] = out;
    });
    return { items: items as BatchSent[] };
  };

  const voltageRule = (first: boolean): Stop | null => {
    const rule = deps.allowed(VOLTAGE);
    if (rule === null) return null;
    if (first) {
      const e = new BridgeError("job_not_allowed", `${notStarted}: ${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule}). Nothing was sent.`);
      e.rule = rule;
      throw e;
    }
    return { reason: `${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule})`, final: false, advice: IGNITION_OFF, label: "stopped" };
  };

  /** The voltage read's answer judged: at the first gate a refusal or a failed read throws, later ones stop. */
  const judge = (first: boolean, out: Sent | Exclude<BatchSent, { notRun: string }>, onFinal: (reason: string) => void): Stop | null => {
    if ("latched" in out) {
      const why = `${VOLTAGE_NAME} would latch the telegram gate: ${out.latched}`;
      if (first) throw new BridgeError("job_would_latch", `${notStarted}: ${why}. Nothing was sent.`);
      return { reason: errorText("job_would_latch", why), final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    if ("stop" in out) return out.stop;
    if ("error" in out) {
      const e = out.error;
      if (first) {
        // A final-class error ends this run: the next call is refused until restart: true.
        if (FINAL_CODES.has(e.code)) onFinal(finalStop(e, reqName(VOLTAGE), w).reason);
        const t = new BridgeError(e.code, `${notStarted}: ${VOLTAGE_NAME} failed: ${cleanText(e.message, 300)} Nothing else was sent.`);
        t.details = e.details;
        t.rule = e.rule;
        throw t;
      }
      const forced = errorStop(e, VOLTAGE, w);
      if (forced) return forced;
      return { reason: `${VOLTAGE_NAME} failed: ${errorText(e.code, cleanText(e.message, 300))}`, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    const v = voltsOf(out.result);
    if (v === null) {
      const why = `${VOLTAGE_NAME} gave no ${VOLT_FIELD} (${jobStatusText(out.result.jobStatus)})`;
      if (first) throw new BridgeError("invalid_arguments", `${notStarted}: ${why}. Nothing else was sent.`);
      return { reason: why, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    lines.push(`Battery (${VOLT_FIELD}): ${v} V at ${localTime(new Date(deps.now()))}`);
    if (v < deps.stopBelowVolts) return { reason: `battery ${v} V is below ${deps.stopBelowVolts} V (battery.sweepStopBelowVolts)`, final: false, advice: IGNITION_OFF, label: "stopped" };
    return null;
  };

  const gate = async (first: boolean, onFinal: (reason: string) => void): Promise<Stop | null> => {
    const refused = voltageRule(first);
    if (refused) return refused;
    return judge(first, await send(VOLTAGE), onFinal);
  };

  return {
    check,
    send,
    sendBatch,
    voltageRefused: () => voltageRule(false),
    judgeVoltage: (out) => judge(false, out, () => {}),
    gate,
    lines,
    reads,
    errorStop: (e, req) => errorStop(e, req, w),
    errorStopFor: (e, what) => (BATCH_FINAL_CODES.has(e.code) ? batchBadRequestStop(e, what, w) : errorStopFor(e, what, w)),
    firstFinalCode: () => firstFinal,
  };
}

/** The voltage is read again after this many modules sent. */
export const VOLTAGE_EVERY = 6;

/** Each request of a sweep or census is counted at this worst case against the budget and the car-session limit. */
export const SWEEP_JOB_TIMEOUT_SECONDS = 10;
/** A sweep or census stops before a request that would take the car session past this. */
export const SWEEP_SESSION_LIMIT_MS = 10 * 60_000;

/** What a module run (sweep or census) needs besides the car loop's own dependencies. */
export interface ModuleRunDeps extends CarLoopDeps {
  /** ISO start of the current car session, recorded in state.sessions. */
  sessionStart: () => string | null;
  store: { save: (s: SweepState) => boolean };
  expectedSilent: readonly { ecu: string; reason: string }[];
  /** How messages name the settings file (Config.settingsName); default config.local.json. */
  settingsName?: string | undefined;
}

/** While a module's read is handled: the loop to send more through, and the stop (set it to stop the run). */
export interface ModuleContext {
  loop: CarLoop;
  stop: Stop | null;
}

/** How a module run differs between the sweep and the census. */
export interface ModuleRunSpec {
  words: LoopWords;
  /** The one job read per module (FS_LESEN, IDENT). */
  job: string;
  /** Seconds this call may use, 10–30. */
  budgetSeconds: number;
  /** When the handler started (ms); the budget runs from here (default: now). */
  startedAt?: number;
  jobTimeoutSeconds: number;
  sessionLimitMs: number;
  /** The module line's text after `NAME: ` when the module gives no answer (IFH-0009). */
  noAnswerText: string;
  /** The module line's text after `NAME: ` when the module's SGBD has no such job (SYS-0008). */
  noJobText: string;
  /**
   * The job answered OKAY: the module line's text after `NAME: `, and what is stored with it. May
   * send more through ctx.loop and set ctx.stop. A read may assume only what ctx.loop answers: it
   * may be handled after a stop is known (Mode `held`), when every send, `check` and `gate` of
   * ctx.loop gives that stop and sends nothing, and asking any of them counts as asking to send.
   * It is called once per module and answer.
   */
  onRead: (ecu: string, r: JobResult, ctx: ModuleContext) => Promise<{ text: string; mark: { faults?: string[]; fields?: Record<string, string> } }>;
  /** The count line, e.g. `Swept 3 of 5 (2 left).` */
  progress: (done: number, total: number) => string;
  /** The last line when every module is done. */
  finishedLine: string;
  /**
   * D6: a second job read in the same pass (the sweep's IDENT with census: true). After a group's
   * request, one request with `job` for each module of the group that is done, not silent, not
   * skipped and without its `ident`, each through the job policy and the pre-flight as a module
   * job is; the outcome is the module's `ident`, an OKAY read's fields its `fields`, and its text
   * ends the module's line (`; JOB: <text>`). Modules owed it from an earlier call are asked first
   * (`NAME: JOB: <text>`). Absent: nothing of this is sent, printed or stored.
   */
  also?: {
    job: string;
    noAnswerText: string;
    noJobText: string;
    onRead: (r: JobResult) => { text: string; fields: Record<string, string> };
  };
}

export interface ModuleRunResult {
  state: SweepState;
  lines: string[];
  /** Why this call stopped early; null when the run finished (state.stopped then says "done"). */
  stop: { reason: string; final: boolean } | null;
  finished: boolean;
  /** Every successful read, the voltage reads included. */
  reads: JobResult[];
  /** The code of the first final-class error of this call's requests (CarLoop.firstFinalCode), for the audit line; null when none. */
  finalCode: string | null;
}

/** True when a job error is EDIABAS's "no answer" (IFH-0009): the module is silent. */
export function isNoAnswer(e: BridgeError): boolean {
  return isNoAnswerError({ code: e.code, message: e.message, details: e.details });
}

/** True when a job error says the module's SGBD has no such job (SYS-0008, job_not_found). */
export function isNoSuchJob(e: BridgeError): boolean {
  return isNoSuchJobError({ code: e.code, message: e.message, details: e.details });
}

/** The modules not yet done, each once, in list order with the last run's silent ones last. */
export function modulesLeft(state: SweepState): ExpectedModule[] {
  const lastSilent = new Set(state.previousSilent.map(up));
  const seen = new Set<string>();
  const todo = state.list.filter((m) => {
    const k = up(m.ecu);
    if (state.done[k] !== undefined || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return [...todo.filter((m) => !lastSilent.has(up(m.ecu))), ...todo.filter((m) => lastSilent.has(up(m.ecu)))];
}

/**
 * The modules owed a second try, each once, in list order: silent, not yet tried twice, not silent
 * in the run this one replaced (the two runs were its two tries) and not in expectedSilent.
 */
export function modulesToRetry(state: SweepState, expectedSilent: readonly { ecu: string }[]): ExpectedModule[] {
  const lastSilent = new Set(state.previousSilent.map(up));
  const expected = new Set(expectedSilent.map((s) => up(s.ecu)));
  const seen = new Set<string>();
  return state.list.filter((m) => {
    const k = up(m.ecu);
    const d = state.done[k];
    if (d === undefined || d.outcome !== "silent" || d.tries === 2 || lastSilent.has(k) || expected.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * The module loop shared by the sweep and the census: runs `spec.job` on each module left in
 * `state` (already chosen by `decide`), then gives each module that gave no answer one second try
 * (modulesToRetry), until both are done or a stop rule fires; mutates and returns
 * it, saving after every module and on the stop. The modules go in groups of up to
 * VOLTAGE_EVERY, each group one jobs request (runPass, sendGroup). Throws (nothing sent) when budgetSeconds is not
 * 10–30, no car session is running or the stop voltage is not set, and (nothing else sent) when
 * the first voltage read is refused, fails or has no reading; a final-class failure there also
 * marks the run stopped for good. Nothing is sent before the first voltage gate has passed.
 * With `spec.also` (D6): the `also` reads owed from an earlier call first (owedPass), and after
 * each group's request its `also` request (sendAlso); the run is done only when none is owed.
 */
export async function runModules(deps: ModuleRunDeps, state: SweepState, spec: ModuleRunSpec): Promise<ModuleRunResult> {
  const w = spec.words;
  const started = spec.startedAt ?? deps.now();
  if (!Number.isFinite(spec.budgetSeconds) || spec.budgetSeconds < 10 || spec.budgetSeconds > 30) {
    throw new BridgeError("invalid_arguments", "budgetSeconds must be a number from 10 to 30. Nothing was sent.");
  }
  if (!Number.isFinite(deps.stopBelowVolts)) {
    throw new BridgeError("config_error", `battery.sweepStopBelowVolts is not set in ${deps.settingsName ?? "config.local.json"}: the ${w.noun} needs it to stop on a low battery. Nothing was sent.`);
  }
  if (deps.sessionStartedAt() === null) {
    throw new BridgeError(
      "invalid_arguments",
      `The ${w.noun} starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ${w.tool}. Nothing was sent.`,
    );
  }

  const loop = createCarLoop(deps, { words: w, budgetSeconds: spec.budgetSeconds, startedAt: started, jobTimeoutSeconds: spec.jobTimeoutSeconds, sessionLimitMs: spec.sessionLimitMs });
  // One list: the loop's voltage lines and pre-flight warnings interleave with the module lines.
  const { lines, reads } = loop;
  /** Modules sent since the last voltage read that passed (D2: it counts modules, not jobs). */
  let sinceVoltage = 0;
  let stop: Stop | null = null;
  const iso = () => new Date(deps.now()).toISOString();

  // A final-class failure at the first voltage read ends this run: the next call is refused until restart: true.
  const onFinal = (reason: string) => {
    state.stopped = { at: iso(), reason, final: true };
    deps.store.save(state);
  };
  /** The voltage gate as a request of its own; after a read that passes, the module count starts again. */
  const gate = async (first: boolean): Promise<Stop | null> => {
    const s = await loop.gate(first, onFinal);
    if (s === null) sinceVoltage = 0;
    return s;
  };
  /** Marks of this call (a module's, a skip or refusal, an ident): a call that ends on the time budget after a module answered marks at least one (Mode). */
  let marks = 0;
  const mark = (ecu: string, outcome: Outcome, extra: { code?: string; variant?: string | null; faults?: string[]; fields?: Record<string, string>; tries?: number } = {}) => {
    marks++;
    state.done[up(ecu)] = { at: iso(), outcome, ...extra };
    deps.store.save(state);
  };
  /**
   * With spec.also: each module line of this call by upper-case ECU (where it is, and the ECU as
   * listed), until its `also` text ends it (alsoLine).
   */
  const lineAt = new Map<string, { at: number; ecu: string }>();
  /** A second try's line reads `NAME: second try: …` and its mark carries `tries: 2`. */
  const say = (ecu: string, second: boolean, text: string) => {
    if (spec.also !== undefined) lineAt.set(up(ecu), { at: lines.length, ecu });
    lines.push(`${cleanName(ecu)}: ${second ? "second try: " : ""}${text}`);
  };
  const markTry = (ecu: string, second: boolean, outcome: Outcome, extra: Parameters<typeof mark>[2] = {}) => mark(ecu, outcome, second ? { ...extra, tries: 2 } : extra);

  /** One module of a pass: skipped (expectedSilent's reason), refused by the job policy (the rule), or to send (refused null). */
  type Entry = { ecu: string; skip?: string; refused: string | null };
  const sendable = (p: Entry) => p.skip === undefined && p.refused === null;

  /**
   * An entry whose only send is its `also` read: its `spec.job` the policy refuses (it is marked at
   * once, taking no place in a group), its `also` job it allows (asked after the last group).
   */
  const alsoOnly = (p: Entry) => spec.also !== undefined && p.skip === undefined && p.refused !== null && alsoAllowed(p.ecu);
  /** An entry that sends something: its job, or only its `also` read. */
  const sends = (p: Entry) => sendable(p) || alsoOnly(p);

  /** A module that takes no place in a group, marked at once: skipped, or refused by the job policy. */
  const markUnsent = (p: Entry, second: boolean) => {
    if (p.skip !== undefined) {
      lines.push(`${cleanName(p.ecu)}: skipped: ${cleanText(p.skip, 200)} (expectedSilent in ${deps.settingsName ?? "config.local.json"})`);
      mark(p.ecu, "skipped");
      return;
    }
    say(p.ecu, second, `${errorText("job_not_allowed", `${spec.job} is not allowed by the job policy`)} (rule ${cleanName(p.refused ?? "")})`);
    markTry(p.ecu, second, "error", { code: "job_not_allowed" });
  };

  /** A stop a request gives, and whether it is only the time budget of an item not run (D4: any stop an item forces wins over that). */
  type Candidate = { stop: Stop; notRun: boolean };
  /**
   * The stop of one request, from its items (the voltage item last): a final stop from any item
   * takes precedence over a non-final one; a stop an item forces over the time budget of an item
   * not run (D4); among stops of the same class, the first in item order is reported.
   */
  const pick = (a: Candidate | null, b: Candidate | null): Candidate | null => {
    if (a === null) return b;
    if (b === null) return a;
    if (a.notRun && !b.notRun) return b;
    if (!a.stop.final && b.stop.final) return b;
    return a;
  };
  /** The stop a module's item forces, known as soon as the answer is in: not run (the budget), or an error that stops the run. */
  const forcedBy = (out: BatchSent, req: Request): Candidate | null => {
    if ("notRun" in out) return { stop: budgetStop(w), notRun: true };
    if (!("error" in out) || isNoAnswer(out.error) || isNoSuchJob(out.error)) return null;
    const s = loop.errorStop(out.error, req);
    return s === null ? null : { stop: s, notRun: false };
  };
  /** A loop that sends nothing: `check`, `send`, `sendBatch` and `gate` give `held` and record that a send was asked. */
  const guarded = (held: Stop): { loop: CarLoop; asked: () => boolean } => {
    let asked = false;
    const ask = () => {
      asked = true;
    };
    const g: CarLoop = {
      ...loop,
      check: () => (ask(), held),
      send: async () => (ask(), { stop: held }),
      sendBatch: async () => (ask(), { stop: held }),
      gate: async () => (ask(), held),
    };
    return { loop: g, asked: () => asked };
  };

  /**
   * How a module's read is handled. `live`: no stop is known yet; its further reads go through
   * the loop, and a stop they set arises at this module, which keeps today's handling (marked,
   * e.g. `not detailed (budget): …`). `held`: a stop is already known (from any other item of the
   * request, earlier or later, from the voltage item, or from an earlier module's read); its
   * further reads go through a loop that sends nothing, and if its read asked to send, the read
   * is set aside: no line, no mark, the module stays to do and the next call reads it again with
   * its further reads. A held read that asks nothing is marked and printed as today, and a stop it
   * sets is ignored (the request's stop stays).
   *
   * Progress across calls: under a stop that is only the time budget (label `budget`), when this
   * call has marked nothing so far (no module, skip or refusal mark, no ident), the first held
   * module whose read asks to send is kept, not set aside: it is marked and printed with the notes
   * its read gave under the held stop (e.g. `not detailed (budget): …`), as the module where a
   * budget stop arises is. After it the rule is as above. So a call that ends on the time budget
   * after a module answered has marked at least one module, and the next call cannot meet the same
   * answer forever. (A call the budget stops before any module answered marks nothing, as before.)
   * Under any other stop nothing is kept.
   */
  type Mode = { kind: "live" } | { kind: "held"; stop: Stop };

  /**
   * One module's item, handled by today's branches: latched, silent, no job, an error (a stop it
   * forces was taken before, by forcedBy; a not-sent one leaves the module as it was), a job status
   * other than OKAY, or a read (spec.onRead, by `mode`). An item not run leaves the module as it
   * was, to do (or to try again). Returns the stop a live read set, else null.
   */
  const handle = async (ecu: string, second: boolean, out: BatchSent, mode: Mode): Promise<Stop | null> => {
    const line = (text: string) => say(ecu, second, text);
    if ("notRun" in out) return null;
    if ("latched" in out) {
      line(errorText("job_would_latch", out.latched));
      markTry(ecu, second, "error", { code: "job_would_latch" });
      return null;
    }
    if ("error" in out) {
      const e = out.error;
      if (isNoAnswer(e)) {
        line(spec.noAnswerText);
        markTry(ecu, second, "silent", { code: e.code });
        return null;
      }
      if (isNoSuchJob(e)) {
        line(spec.noJobText);
        markTry(ecu, second, "no_job", { code: e.code });
        return null;
      }
      const forced = loop.errorStop(e, { ecu, job: spec.job });
      // Nothing reached the car: the module stays as it was, to do (or to try again).
      if (forced && !forced.final) return null;
      line(errorText(e.code, cleanText(e.message, 300)));
      markTry(ecu, second, "error", { code: e.code });
      return null;
    }
    const r = out.result;
    const variant = r.variant ?? null;
    if (r.jobStatus !== "OKAY") {
      line(`${spec.job} ended with ${jobStatusText(r.jobStatus)}`);
      markTry(ecu, second, "error", { code: "job_status", variant });
      return null;
    }
    const g = mode.kind === "live" ? null : guarded(mode.stop);
    const ctx: ModuleContext = { loop: g?.loop ?? loop, stop: null };
    const read = await spec.onRead(ecu, r, ctx);
    // Set aside, unless it is the module kept for progress under a budget-only stop (Mode).
    if (g?.asked() && !(mode.kind === "held" && mode.stop.label === budgetStop(w).label && marks === 0)) return null;
    line(read.text);
    markTry(ecu, second, "read", { variant, ...read.mark });
    // A stop set while a stop was already in force is not this request's stop: the first one stays.
    return mode.kind === "live" ? ctx.stop : null;
  };

  /**
   * One group's request (D1, D2, D4, D5): the group's jobs as one jobs request, the voltage read
   * as its last item when `withVoltage`, then each module handled in list order. Sets `stop`. The
   * stops the answer forces (items, the voltage read) are known as soon as it is in, and after any
   * stop nothing more is sent: each module is handled `live` until a stop is known, then `held`
   * (see Mode for the rule). A not-run or not-sent item leaves its module to do.
   */
  const sendGroup = async (group: string[], second: boolean, withVoltage: boolean): Promise<Set<string>> => {
    const reqs: Request[] = group.map((ecu) => ({ ecu, job: spec.job }));
    // A voltage read the policy refuses stops the run after this request, where today's gate stood.
    const refused = withVoltage ? loop.voltageRefused() : null;
    let voltage: Candidate | null = refused === null ? null : { stop: refused, notRun: false };
    const withRead = withVoltage && refused === null;
    const out = await loop.sendBatch(withRead ? [...reqs, VOLTAGE] : reqs);
    if ("stop" in out) {
      // Nothing was sent: every module of the group stays as it was.
      stop = out.stop;
      return new Set();
    }
    if ("error" in out) {
      // D5: a whole-request failure that stops the run (final, a batch the engine rejects as
      // malformed included, not sent, cancelled) marks no module of the group.
      const e = out.error;
      const sent = group.filter((_ecu, i) => out.latched[i] === null);
      const names = sent.map((ecu) => cleanName(ecu)).join(", ");
      const forced = loop.errorStopFor(e, `${names} ${spec.job}`);
      if (forced) {
        stop = forced;
        return new Set();
      }
      // Any other: each module sent is marked error with its code, in one line (with spec.also one
      // line per module, for its IDENT text to end), and the run goes on; a module left out as
      // would-latch keeps its own line and mark.
      group.forEach((ecu, i) => {
        const latched = out.latched[i];
        if (latched === null || latched === undefined) return;
        say(ecu, second, errorText("job_would_latch", latched));
        markTry(ecu, second, "error", { code: "job_would_latch" });
      });
      if (spec.also !== undefined) for (const ecu of sent) say(ecu, second, errorText(e.code, cleanText(e.message, 300)));
      else if (sent.length > 0) lines.push(`${names}: ${second ? "second try: " : ""}${errorText(e.code, cleanText(e.message, 300))}`);
      for (const ecu of sent) markTry(ecu, second, "error", { code: e.code });
      sinceVoltage += sent.length;
      stop = voltage?.stop ?? null;
      return new Set(sent.map(up));
    }
    const items = out.items.slice(0, group.length);
    if (withRead) {
      const v = out.items[group.length]!;
      if ("notRun" in v) voltage = { stop: budgetStop(w), notRun: true };
      else {
        const s = loop.judgeVoltage(v);
        voltage = s === null ? null : { stop: s, notRun: false };
      }
    }
    const counted = new Set(group.filter((_ecu, i) => "result" in items[i]! || "error" in items[i]!).map(up));
    sinceVoltage += counted.size;
    if (withRead && voltage === null) sinceVoltage = 0;

    // The stops the answer forces, known before any module is handled.
    let found: Candidate | null = null;
    items.forEach((it, i) => {
      found = pick(found, forcedBy(it, reqs[i]!));
    });
    found = pick(found, voltage);
    for (let i = 0; i < group.length; i++) {
      const known: Candidate | null = found;
      if (known === null) {
        const s = await handle(group[i]!, second, items[i]!, { kind: "live" });
        if (s !== null) found = { stop: s, notRun: false };
      } else await handle(group[i]!, second, items[i]!, { kind: "held", stop: known.stop });
    }
    stop = found?.stop ?? null;
    return counted;
  };

  /** A module owed its `also` read: done, not silent, not skipped, without its ident. */
  const alsoDue = (ecu: string): boolean => {
    const d = state.done[up(ecu)];
    return d !== undefined && d.outcome !== "silent" && d.outcome !== "skipped" && d.ident === undefined;
  };
  /** The modules owed their `also` read, each once, in list order (none without spec.also). */
  const alsoOwed = (): string[] => {
    if (spec.also === undefined) return [];
    const seen = new Set<string>();
    return state.list
      .filter((m) => {
        const k = up(m.ecu);
        if (seen.has(k) || !alsoDue(k)) return false;
        seen.add(k);
        return true;
      })
      .map((m) => m.ecu);
  };
  /** This call's modules whose line waits for its `also` text, in line order. */
  const waiting = (): string[] =>
    [...lineAt.entries()]
      .filter(([k]) => alsoDue(k))
      .sort((a, b) => a[1].at - b[1].at)
      .map(([, v]) => v.ecu);
  /** The `also` job is allowed by the job policy for this module. */
  const alsoAllowed = (ecu: string) => deps.allowed({ ecu, job: spec.also!.job }) === null;
  /** The module's `also` text: the end of its line in this call (`; JOB: <text>`), or, owed from an earlier call, a line `NAME: JOB: <text>`. */
  const alsoLine = (ecu: string, earlier: boolean, text: string) => {
    const job = spec.also!.job;
    if (earlier) {
      lines.push(`${cleanName(ecu)}: ${job}: ${text}`);
      return;
    }
    const l = lineAt.get(up(ecu));
    if (l === undefined) return;
    lines[l.at] = `${lines[l.at]}; ${job}: ${text}`;
    lineAt.delete(up(ecu));
  };
  /** The `also` result's own variant, kept whenever the job ran and gave a result (as a census keeps it: its record compares variants). */
  const variantOf = (r: JobResult): { variant?: string } => (typeof r.variant === "string" ? { variant: r.variant } : {});
  const markAlso = (ecu: string, ident: IdentMark, fields?: Record<string, string>) => {
    const k = up(ecu);
    marks++;
    state.done[k] = { ...state.done[k]!, ident, ...(fields === undefined ? {} : { fields }) };
    deps.store.save(state);
  };

  /**
   * One `also` request (D6) for `ecus`: those the job policy refuses are marked error
   * job_not_allowed and not sent; the rest go as one jobs request, the voltage read as its last
   * item when `withVoltage` (D2). Sets `stop`. An answer that came back is kept whatever stop the
   * request gives (it needs nothing more); a module whose read was not sent or not run is owed
   * (`not asked (<label>)`) and asked again by the next call. `counted`: modules already counted
   * toward the voltage gate by the group's own request (upper case); `earlier`: owed from an
   * earlier call (lines of their own).
   */
  const sendAlso = async (ecus: string[], counted: ReadonlySet<string>, withVoltage: boolean, earlier: boolean): Promise<void> => {
    const a = spec.also!;
    const texts = new Map<string, string>();
    const owe = (ecu: string, label: string) => texts.set(ecu, `not asked (${label})`);
    const emit = () => {
      for (const ecu of ecus) {
        const t = texts.get(ecu);
        if (t !== undefined) alsoLine(ecu, earlier, t);
      }
    };
    const ask: string[] = [];
    for (const ecu of ecus) {
      const rule = deps.allowed({ ecu, job: a.job });
      if (rule === null) {
        ask.push(ecu);
        continue;
      }
      markAlso(ecu, { outcome: "error", code: "job_not_allowed" });
      texts.set(ecu, `${errorText("job_not_allowed", `${a.job} is not allowed by the job policy`)} (rule ${cleanName(rule)})`);
    }
    if (ask.length === 0) {
      emit();
      return;
    }
    const reqs: Request[] = ask.map((ecu) => ({ ecu, job: a.job }));
    const refused = withVoltage ? loop.voltageRefused() : null;
    let voltage: Candidate | null = refused === null ? null : { stop: refused, notRun: false };
    const withRead = withVoltage && refused === null;
    const out = await loop.sendBatch(withRead ? [...reqs, VOLTAGE] : reqs);
    if ("stop" in out) {
      stop = out.stop;
      for (const ecu of ask) owe(ecu, out.stop.label);
      emit();
      return;
    }
    if ("error" in out) {
      const e = out.error;
      const sent = ask.filter((_ecu, i) => out.latched[i] === null);
      const forced = loop.errorStopFor(e, `${sent.map((ecu) => cleanName(ecu)).join(", ")} ${a.job}`);
      if (forced) {
        // D5: a whole-request failure that stops the run (final, bad_request, not sent, cancelled) marks nothing: every read stays owed.
        stop = forced;
        for (const ecu of ask) owe(ecu, forced.label);
        emit();
        return;
      }
      ask.forEach((ecu, i) => {
        const latched = out.latched[i];
        if (latched === null || latched === undefined) {
          markAlso(ecu, { outcome: "error", code: e.code });
          texts.set(ecu, errorText(e.code, cleanText(e.message, 300)));
        } else {
          markAlso(ecu, { outcome: "error", code: "job_would_latch" });
          texts.set(ecu, errorText("job_would_latch", latched));
        }
      });
      sinceVoltage += sent.filter((ecu) => !counted.has(up(ecu))).length;
      stop = voltage?.stop ?? null;
      emit();
      return;
    }
    const items = out.items.slice(0, ask.length);
    if (withRead) {
      const v = out.items[ask.length]!;
      if ("notRun" in v) voltage = { stop: budgetStop(w), notRun: true };
      else {
        const s = loop.judgeVoltage(v);
        voltage = s === null ? null : { stop: s, notRun: false };
      }
    }
    sinceVoltage += ask.filter((ecu, i) => ("result" in items[i]! || "error" in items[i]!) && !counted.has(up(ecu))).length;
    if (withRead && voltage === null) sinceVoltage = 0;
    let found: Candidate | null = null;
    items.forEach((it, i) => {
      found = pick(found, forcedBy(it, reqs[i]!));
    });
    found = pick(found, voltage);
    ask.forEach((ecu, i) => {
      const it = items[i]!;
      if ("notRun" in it) {
        owe(ecu, budgetStop(w).label);
        return;
      }
      if ("latched" in it) {
        markAlso(ecu, { outcome: "error", code: "job_would_latch" });
        texts.set(ecu, errorText("job_would_latch", it.latched));
        return;
      }
      if ("error" in it) {
        const e = it.error;
        if (isNoAnswer(e)) {
          markAlso(ecu, { outcome: "silent", code: e.code });
          texts.set(ecu, a.noAnswerText);
          return;
        }
        if (isNoSuchJob(e)) {
          markAlso(ecu, { outcome: "no_job", code: e.code });
          texts.set(ecu, a.noJobText);
          return;
        }
        const forced = loop.errorStop(e, reqs[i]!);
        // Nothing reached the car: the read stays owed.
        if (forced && !forced.final) {
          owe(ecu, forced.label);
          return;
        }
        markAlso(ecu, { outcome: "error", code: e.code });
        texts.set(ecu, errorText(e.code, cleanText(e.message, 300)));
        return;
      }
      const r = it.result;
      if (r.jobStatus !== "OKAY") {
        markAlso(ecu, { outcome: "error", code: "job_status", ...variantOf(r) });
        texts.set(ecu, `${a.job} ended with ${jobStatusText(r.jobStatus)}`);
        return;
      }
      const read = a.onRead(r);
      markAlso(ecu, { outcome: "read", ...variantOf(r) }, read.fields);
      texts.set(ecu, read.text);
    });
    stop = found?.stop ?? null;
    emit();
  };

  /** A second try is owed now (D2: one owed when a request is composed means more will be sent after it). */
  const retryOwed = () => modulesToRetry(state, deps.expectedSilent).some((m) => deps.allowed({ ecu: m.ecu, job: spec.job }) === null);

  /**
   * One pass, first tries or second tries, in groups (D1, D2): up to VOLTAGE_EVERY modules sent
   * since the last voltage read, a module skipped or refused marked at once and taking no place.
   * A group carries the voltage read as its last item when more will be sent after it in this
   * call: modules of this pass left to send, or (first tries) a second try already owed. When a
   * request is due and the last one carried no voltage read, the gate runs on its own first.
   */
  const runPass = async (entries: Entry[], second: boolean): Promise<void> => {
    let at = 0;
    /**
     * More will be sent after the request being composed in this pass: a module left to send, an
     * `also` read of a module left whose job the policy refuses (marked at once, asked after the
     * last group), or (first tries) a second try already owed.
     */
    const moreAfter = () => entries.slice(at).some(sends) || (!second && retryOwed());
    while (stop === null && at < entries.length) {
      if (sinceVoltage >= VOLTAGE_EVERY && entries.slice(at).some(sendable)) {
        stop = await gate(false);
        if (stop) return;
      }
      const room = sinceVoltage >= VOLTAGE_EVERY ? VOLTAGE_EVERY : VOLTAGE_EVERY - sinceVoltage;
      const group: string[] = [];
      while (at < entries.length && group.length < room) {
        const p = entries[at++]!;
        if (sendable(p)) group.push(p.ecu);
        else markUnsent(p, second);
      }
      if (group.length === 0) continue;
      if (spec.also === undefined) {
        await sendGroup(group, second, entries.slice(at).some(sendable) || (!second && retryOwed()));
        continue;
      }
      // D6: the group's request (no voltage item), its modules handled, then, with no stop, its
      // `also` requests; the last carries the voltage read when more will be sent after it, judged
      // now (a second try the group's own request made owed is more to send).
      const counted = await sendGroup(group, second, false);
      const ask = waiting();
      if (stop === null && ask.length > 0) await alsoRequests(ask, counted, false, true, moreAfter);
    }
    // Modules marked without a request (refused by the job policy) after the last group still owe their `also` read.
    if (spec.also !== undefined && stop === null && waiting().length > 0) await alsoRequests(waiting(), new Set(), false, false, moreAfter);
  };

  /**
   * `also` reads for `ecus`, in requests of up to VOLTAGE_EVERY modules (a module whose `also` job
   * the policy refuses takes no place: it is marked, not sent), under D2 as runPass: before each
   * request but a group's first, the gate on its own when VOLTAGE_EVERY modules were sent since
   * the last voltage read (and such a request holds only as many as are left to that count); each
   * carries the voltage read last when more will be sent after it (a further request here, or
   * `moreAfter`). `groupFirst`: the first request follows its group's own request (its modules
   * are already counted, `counted`). Stops at the first stop; the rest stay owed.
   */
  const alsoRequests = async (ecus: string[], counted: ReadonlySet<string>, earlier: boolean, groupFirst: boolean, moreAfter: () => boolean): Promise<void> => {
    let at = 0;
    let first = groupFirst;
    while (stop === null && at < ecus.length) {
      if (!first && sinceVoltage >= VOLTAGE_EVERY && ecus.slice(at).some(alsoAllowed)) {
        stop = await gate(false);
        if (stop) return;
      }
      // A group's first request holds up to VOLTAGE_EVERY modules whatever the count: the group's own
      // modules were counted by its request. A module whose FS_LESEN the policy refused was never
      // counted, so it can take the count past VOLTAGE_EVERY; this request then carries the voltage
      // read as its last item whenever more follows, and a read that passes sets the count to 0.
      const room = first || sinceVoltage >= VOLTAGE_EVERY ? VOLTAGE_EVERY : VOLTAGE_EVERY - sinceVoltage;
      const batch: string[] = [];
      let n = 0;
      while (at < ecus.length && (n < room || !alsoAllowed(ecus[at]!))) {
        const ecu = ecus[at++]!;
        batch.push(ecu);
        if (alsoAllowed(ecu)) n++;
      }
      await sendAlso(batch, counted, ecus.slice(at).some(alsoAllowed) || moreAfter(), earlier);
      first = false;
    }
  };

  /** The `also` reads owed from earlier calls, asked first (alsoRequests); each module counts toward the gate. */
  const owedPass = async (owed: string[], plan: Entry[]): Promise<void> =>
    alsoRequests(owed, new Set(), true, false, () => plan.some(sends) || retryOwed());

  // The modules left, in list order with last run's silent ones last, and what to do with each.
  const plan: Entry[] = modulesLeft(state).map((m) => {
    const skip = deps.expectedSilent.find((s) => up(s.ecu) === up(m.ecu));
    if (skip) return { ecu: m.ecu, skip: skip.reason, refused: null };
    return { ecu: m.ecu, refused: deps.allowed({ ecu: m.ecu, job: spec.job }) };
  });
  // `also` reads owed from an earlier call (D6), asked first after the first gate.
  const owed = alsoOwed();
  // A second try or an `also` read owed from an earlier call needs the first gate too, even with no first try left.
  // An `also` read alone (a module whose own job the policy refuses) needs it as well (sends).
  if (plan.some(sends) || retryOwed() || owed.some(alsoAllowed)) {
    stop = await gate(true);
    // The run has read in this car session once the first gate has passed.
    const start = stop === null ? deps.sessionStart() : null;
    if (start !== null && !state.sessions.includes(start)) state.sessions.push(start);
  }

  if (stop === null) await owedPass(owed, plan);

  // First tries.
  await runPass(plan, false);

  // Second tries, once every module on the list has had its first: those owed from earlier calls
  // and those silent in this one (sent, so the first gate has passed).
  if (stop === null) {
    await runPass(
      modulesToRetry(state, deps.expectedSilent).map((m) => ({ ecu: m.ecu, refused: deps.allowed({ ecu: m.ecu, job: spec.job }) })),
      true,
    );
  }

  // After a stop, a module of this call whose `also` read was not sent says so; it is owed.
  if (stop !== null) for (const ecu of waiting()) alsoLine(ecu, false, `not asked (${(stop as Stop).label})`);

  const total = state.list.length;
  const done = state.list.filter((m) => state.done[up(m.ecu)] !== undefined).length;
  const finished = stop === null;
  state.stopped = finished ? { at: iso(), reason: "done", final: true } : { at: iso(), reason: stop!.reason, final: stop!.final };
  deps.store.save(state);
  lines.push(spec.progress(done, total));
  // The count says nothing is left while second tries still are: name them. Not after a final stop:
  // only restart: true goes on, and the new run counts these modules as silent in the run it replaced.
  const retries = finished || stop!.final ? [] : modulesToRetry(state, deps.expectedSilent);
  if (retries.length > 0) lines.push(`Second try owed: ${retries.map((m) => cleanName(m.ecu)).join(", ")}.`);
  const alsoLeft = finished || stop!.final ? [] : alsoOwed();
  if (alsoLeft.length > 0) lines.push(`${spec.also!.job} owed: ${alsoLeft.map((ecu) => cleanName(ecu)).join(", ")}.`);
  lines.push(finished ? spec.finishedLine : `Stopped: ${stop!.reason} — ${stop!.advice}`);
  return { state, lines, stop: finished ? null : { reason: stop!.reason, final: stop!.final }, finished, reads, finalCode: loop.firstFinalCode() };
}
