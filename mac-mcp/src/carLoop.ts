import type { JobResult } from "./agentClient.js";
import { BridgeError, cleanText, errorText, toBridgeError } from "./errors.js";
import { cleanName, jobStatusText, localTime } from "./formatCommon.js";
import { findKey } from "./formatEdiabas.js";
import type { Verdict } from "./preflight.js";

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
  /** Each request is counted at this worst case against the budget and the car-session limit. */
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
}

/** After one of these, the sweep stops for good: it must be restarted once the cause is dealt with. */
export const FINAL_CODES: ReadonlySet<string> = new Set([
  "telegram_not_allowed",
  "telegram_check_unavailable",
  "ediabas_unavailable",
  "cable_in_use",
  "ediabas_request_lost",
  "job_timeout",
]);

/**
 * These mean the request never reached the car (VM, agent or this Mac's side): the sweep stops,
 * not final, and the module stays to do.
 */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  "vm_not_running",
  "agent_not_answering",
  "unauthorized",
  "ediabas_busy",
  "policy_mismatch",
  "policy_unavailable",
  "agent_outdated",
  "local_network_blocked",
  "forbidden",
  "no_token",
  "wrong_service",
  "config_error",
  // EDIABAS could not open the interface (IFH-0018): nothing went out on the cable.
  "cable_not_found",
]);

const callAgain = (w: LoopWords) => `call ${w.tool} again.`;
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
  if (NOT_SENT_CODES.has(e.code)) {
    return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${cleanName(req.ecu)} ${req.job}; it did not reach the car)`, final: false, advice: `deal with the cause (vm_health), then ${callAgain(w)}`, label: "stopped" };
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

export function createCarLoop(deps: CarLoopDeps, o: CarLoopOptions): CarLoop {
  const w = o.words ?? SWEEP_WORDS;
  const notStarted = `The ${w.noun} did not start`;
  const budgetMs = o.budgetSeconds * 1000;
  const jobMs = o.jobTimeoutSeconds * 1000;
  const lines: string[] = [];
  const reads: JobResult[] = [];

  const check = (): Stop | null => {
    const t = deps.now();
    const s = deps.sessionStartedAt();
    if (s === null) return { reason: "no car session (no read from the car in the last 5 min)", final: false, advice: `run ediabas_vehicle_status, then ${callAgain(w)}`, label: "no car session" };
    if (t - s + jobMs > o.sessionLimitMs) return { reason: `car session at ${o.sessionLimitMs / 60_000} min`, final: false, advice: IGNITION_OFF, label: "car session limit" };
    if (t - o.startedAt + jobMs > budgetMs) return { reason: "time budget", final: false, advice: callAgain(w), label: "budget" };
    return null;
  };

  /** The pre-flight of a job about to be sent: its detail when it would latch the gate (not to be sent), else null; prints a warning. */
  const warned = new Set<string>();
  const latches = async (req: Request): Promise<string | null> => {
    const v = await deps.preflight({ ecu: req.ecu, job: req.job });
    if (v.verdict === "would_latch") return cleanText(v.detail, 300);
    // Once per job: the details of one module share it.
    const key = `${up(req.ecu)}:${up(req.job)}`;
    if (v.warning && !warned.has(key)) {
      warned.add(key);
      lines.push(v.warning);
    }
    return null;
  };

  const send = async (req: Request): Promise<Sent> => {
    const latch = await latches(req);
    if (latch !== null) return { latched: latch };
    const s = check();
    if (s) return { stop: s };
    try {
      const r = await deps.runJob(req);
      reads.push(r);
      return { result: r };
    } catch (e) {
      return { error: toBridgeError(e) };
    }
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
      const why = `${VOLTAGE_NAME} would latch the agent's telegram gate: ${out.latched}`;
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

  return { check, send, gate, lines, reads, errorStop: (e, req) => errorStop(e, req, w) };
}
