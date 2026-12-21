import type { JobResult } from "./apiTypes.js";
import { BridgeError, cleanText, errorText, toBridgeError } from "./errors.js";
import { cleanName, jobStatusText, localTime } from "./formatCommon.js";
import type { ExpectedModule } from "./faTrc.js";
import { findKey, isNoAnswerError, isNoSuchJobError } from "./formatEdiabas.js";
import { ENGINE_BREAK_GRACE_MS, ENGINE_ENDE_GRACE_MS } from "./nativeClient.js";
import type { Verdict } from "./preflight.js";
import type { Outcome, SweepState } from "./sweepState.js";

/**
 * The guarded send loop shared by ediabas_sweep and ediabas_census: every request to the car goes
 * through `send`, which runs the pre-flight first and then checks the car-session limit and the
 * time budget; `gate` reads the battery voltage and stops below the configured level.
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
  /** Runs one job; throws BridgeError. */
  runJob: (req: Request) => Promise<JobResult>;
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

export interface CarLoop {
  /** The stop that the next request would trigger, or null. */
  check(): Stop | null;
  /** Every request to the car goes through here: the pre-flight, then `check`, then the job. */
  send(req: Request): Promise<Sent>;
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
  /** The code of the first request through `send` that failed with a final-class error (FINAL_CODES), else null. */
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

const callAgain = (w: LoopWords) => `call ${w.tool} again.`;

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

const VOLTAGE: Request = { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE" };
const VOLT_FIELD = "STAT_UBATT_IBS_WERT";
const VOLTAGE_NAME = `the battery voltage read (${VOLTAGE.ecu} ${VOLTAGE.job})`;

const up = (s: string) => s.toUpperCase();

function finalStop(e: BridgeError, req: Request, w: LoopWords): Stop {
  return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${cleanName(req.ecu)} ${req.job})`, final: true, advice: restartAdvice(w), label: "stopped" };
}

/** The stop an error forces (final, or not-sent), or null when the loop carries on. */
export function errorStop(e: BridgeError, req: Request, w: LoopWords = SWEEP_WORDS): Stop | null {
  if (FINAL_CODES.has(e.code)) return finalStop(e, req, w);
  // Not sent, as NOT_SENT_CODES are, but in the cancel's own words (guardedCarSend turns it into this stop first).
  if (e.code === CANCELLED) return cancelStop(w);
  if (NOT_SENT_CODES.has(e.code)) {
    return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${cleanName(req.ecu)} ${req.job}; it did not reach the car)`, final: false, advice: `deal with the cause (bridge_health), then ${callAgain(w)}`, label: "stopped" };
  }
  return null;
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
 * sent: its detail), then the run's limits (car session, budget: the stop), then the job (its
 * result, or its error, never thrown). The job policy is checked by each caller before, in its
 * own words; the engine's health once per call, before the first.
 */
export async function guardedCarSend(g: GuardedSendDeps, req: Request, w: LoopWords = SWEEP_WORDS): Promise<Sent> {
  const v = await g.preflight({ ecu: req.ecu, job: req.job });
  if (v.verdict === "would_latch") return { latched: cleanText(v.detail, 300) };
  if (v.warning) g.warn(req, v.warning);
  const s = g.check();
  if (s) return { stop: s };
  try {
    return { result: await g.runJob(req) };
  } catch (e) {
    const err = toBridgeError(e);
    // The cancel came after the check above, while the request waited: nothing was written, so it is the same stop.
    if (err.code === CANCELLED) return { stop: cancelStop(w) };
    return { error: err };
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

  const check = (): Stop | null => {
    // Between requests only: a request already written to the engine is never broken off.
    if (deps.signal?.aborted === true) return cancelStop(w);
    const t = deps.now();
    const s = deps.sessionStartedAt();
    if (s === null) return { reason: "no car session (no read from the car in the last 5 min)", final: false, advice: `run ediabas_vehicle_status, then ${callAgain(w)}`, label: "no car session" };
    if (t - s + sessionJobMs > o.sessionLimitMs) return { reason: `car session at ${o.sessionLimitMs / 60_000} min`, final: false, advice: IGNITION_OFF, label: "car session limit" };
    if (t - o.startedAt + jobMs > budgetMs) return { reason: "time budget", final: false, advice: callAgain(w), label: "budget" };
    return null;
  };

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

  const gate = async (first: boolean, onFinal: (reason: string) => void): Promise<Stop | null> => {
    const rule = deps.allowed(VOLTAGE);
    if (rule !== null) {
      if (first) {
        const e = new BridgeError("job_not_allowed", `${notStarted}: ${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule}). Nothing was sent.`);
        e.rule = rule;
        throw e;
      }
      return { reason: `${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule})`, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    const out = await send(VOLTAGE);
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
        if (FINAL_CODES.has(e.code)) onFinal(finalStop(e, VOLTAGE, w).reason);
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

  return { check, send, gate, lines, reads, errorStop: (e, req) => errorStop(e, req, w), firstFinalCode: () => firstFinal };
}

/** The voltage is read again after this many modules sent. */
export const VOLTAGE_EVERY = 6;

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
  /** The job answered OKAY: the module line's text after `NAME: `, and what is stored with it. May send more through ctx.loop and set ctx.stop. */
  onRead: (ecu: string, r: JobResult, ctx: ModuleContext) => Promise<{ text: string; mark: { faults?: string[]; fields?: Record<string, string> } }>;
  /** The count line, e.g. `Swept 3 of 5 (2 left).` */
  progress: (done: number, total: number) => string;
  /** The last line when every module is done. */
  finishedLine: string;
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
 * it, saving after every module and on the stop. Throws (nothing sent) when budgetSeconds is not
 * 10–30, no car session is running or the stop voltage is not set, and (nothing else sent) when
 * the first voltage read is refused, fails or has no reading; a final-class failure there also
 * marks the run stopped for good. Nothing is sent before the first voltage gate has passed.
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
  const { lines, reads, send } = loop;
  let sinceVoltage = 0;
  let stop: Stop | null = null;
  const iso = () => new Date(deps.now()).toISOString();

  // A final-class failure at the first voltage read ends this run: the next call is refused until restart: true.
  const onFinal = (reason: string) => {
    state.stopped = { at: iso(), reason, final: true };
    deps.store.save(state);
  };
  /** The voltage gate; after a read that passes, the module count starts again. */
  const gate = async (first: boolean): Promise<Stop | null> => {
    const s = await loop.gate(first, onFinal);
    if (s === null) sinceVoltage = 0;
    return s;
  };
  const mark = (ecu: string, outcome: Outcome, extra: { code?: string; variant?: string | null; faults?: string[]; fields?: Record<string, string>; tries?: number } = {}) => {
    state.done[up(ecu)] = { at: iso(), outcome, ...extra };
    deps.store.save(state);
  };

  /**
   * One try of one module, the first or the second, by one path: the job policy (`refused`, the
   * rule that refuses the job, or null), the voltage gate every VOLTAGE_EVERY modules sent, the
   * guarded send, and the handling of its answer. A second try's line reads `NAME: second try: …`
   * and its mark carries `tries: 2`. Sets `stop` to stop the run; a stop before the job is sent
   * leaves the module as it was.
   */
  const tryModule = async (ecu: string, refused: string | null, second: boolean): Promise<void> => {
    const name = cleanName(ecu);
    const line = (text: string) => lines.push(`${name}: ${second ? "second try: " : ""}${text}`);
    const markTry = (outcome: Outcome, extra: Parameters<typeof mark>[2] = {}) => mark(ecu, outcome, second ? { ...extra, tries: 2 } : extra);
    if (refused) {
      line(`${errorText("job_not_allowed", `${spec.job} is not allowed by the job policy`)} (rule ${cleanName(refused)})`);
      markTry("error", { code: "job_not_allowed" });
      return;
    }
    if (sinceVoltage >= VOLTAGE_EVERY) {
      stop = await gate(false);
      if (stop) return;
    }

    const req = { ecu, job: spec.job };
    const out = await send(req);
    if ("latched" in out) {
      line(errorText("job_would_latch", out.latched));
      markTry("error", { code: "job_would_latch" });
      return;
    }
    if ("stop" in out) {
      stop = out.stop;
      return;
    }
    sinceVoltage++;
    if ("error" in out) {
      const e = out.error;
      if (isNoAnswer(e)) {
        line(spec.noAnswerText);
        markTry("silent", { code: e.code });
        return;
      }
      if (isNoSuchJob(e)) {
        line(spec.noJobText);
        markTry("no_job", { code: e.code });
        return;
      }
      const forced = loop.errorStop(e, req);
      if (forced && !forced.final) {
        // Nothing reached the car: the module stays as it was, to do (or to try again).
        stop = forced;
        return;
      }
      line(errorText(e.code, cleanText(e.message, 300)));
      markTry("error", { code: e.code });
      stop = forced;
      return;
    }
    const r = out.result;
    const variant = r.variant ?? null;
    if (r.jobStatus !== "OKAY") {
      line(`${spec.job} ended with ${jobStatusText(r.jobStatus)}`);
      markTry("error", { code: "job_status", variant });
      return;
    }
    const ctx: ModuleContext = { loop, stop: null };
    const read = await spec.onRead(ecu, r, ctx);
    stop = ctx.stop;
    line(read.text);
    markTry("read", { variant, ...read.mark });
  };

  // The modules left, in list order with last run's silent ones last, and what to do with each.
  const plan = modulesLeft(state).map((m) => {
    const skip = deps.expectedSilent.find((s) => up(s.ecu) === up(m.ecu));
    if (skip) return { m, skip: skip.reason };
    return { m, refused: deps.allowed({ ecu: m.ecu, job: spec.job }) };
  });
  // A second try owed from an earlier call needs the first gate too, even with no first try left.
  const retryToSend = modulesToRetry(state, deps.expectedSilent).some((m) => deps.allowed({ ecu: m.ecu, job: spec.job }) === null);

  if (plan.some((p) => p.skip === undefined && p.refused === null) || retryToSend) {
    stop = await gate(true);
    // The run has read in this car session once the first gate has passed.
    const start = stop === null ? deps.sessionStart() : null;
    if (start !== null && !state.sessions.includes(start)) state.sessions.push(start);
  }

  // First tries.
  for (const p of plan) {
    if (stop) break;
    if (p.skip !== undefined) {
      lines.push(`${cleanName(p.m.ecu)}: skipped: ${cleanText(p.skip, 200)} (expectedSilent in ${deps.settingsName ?? "config.local.json"})`);
      mark(p.m.ecu, "skipped");
      continue;
    }
    await tryModule(p.m.ecu, p.refused ?? null, false);
  }

  // Second tries, once every module on the list has had its first: those owed from earlier calls
  // and those silent in this one (sent, so the first gate has passed).
  if (stop === null) {
    for (const m of modulesToRetry(state, deps.expectedSilent)) {
      if (stop) break;
      await tryModule(m.ecu, deps.allowed({ ecu: m.ecu, job: spec.job }), true);
    }
  }

  const total = state.list.length;
  const done = state.list.filter((m) => state.done[up(m.ecu)] !== undefined).length;
  const finished = stop === null;
  state.stopped = finished ? { at: iso(), reason: "done", final: true } : { at: iso(), reason: stop!.reason, final: stop!.final };
  deps.store.save(state);
  lines.push(spec.progress(done, total));
  // The count says nothing is left while second tries still are: name them. Not after a final stop:
  // only restart: true goes on, and the new run counts these modules as silent in the run it replaced.
  const owed = finished || stop!.final ? [] : modulesToRetry(state, deps.expectedSilent);
  if (owed.length > 0) lines.push(`Second try owed: ${owed.map((m) => cleanName(m.ecu)).join(", ")}.`);
  lines.push(finished ? spec.finishedLine : `Stopped: ${stop!.reason} — ${stop!.advice}`);
  return { state, lines, stop: finished ? null : { reason: stop!.reason, final: stop!.final }, finished, reads, finalCode: loop.firstFinalCode() };
}
