import type { JobResult } from "./agentClient.js";
import { BridgeError, cleanText, errorText, toBridgeError } from "./errors.js";
import type { ExpectedModule } from "./faTrc.js";
import { faultStatus } from "./faultStatus.js";
import { cleanName, jobStatusText, localTime, plural, type ResultSet } from "./formatCommon.js";
import { detailCodes, faultCode, faultCodeOf, findKey, isFaultSet, isNoAnswerError, MAX_DETAILS, type SilentEcu } from "./formatEdiabas.js";
import type { Verdict } from "./preflight.js";
import type { Outcome, SweepState, SweepStore } from "./sweepState.js";

/**
 * One call of the whole-car fault sweep (spec "#4 ediabas_sweep"): reads FS_LESEN module by
 * module, with a battery voltage gate before the first and after every VOLTAGE_EVERY modules,
 * until the list is done or a stop rule fires. This sends to the car without per-read approval,
 * so every request goes through `send`, which checks the car-session limit and the time budget
 * first; after any stop nothing more is sent.
 */

/** Each request is counted at this worst case against the budget and the car-session limit. */
export const SWEEP_JOB_TIMEOUT_SECONDS = 10;
/** The voltage is read again after this many modules sent. */
export const VOLTAGE_EVERY = 6;
/** The sweep stops before a request that would take the car session past this. */
export const SWEEP_SESSION_LIMIT_MS = 10 * 60_000;

type Request = { ecu: string; job: string; args?: string };

/**
 * The pre-flight telegram check of one job, under the config. `would_latch`: the job is not sent.
 * Any other verdict sends it; `warning` (a would-latch job the config lets run) is printed first.
 */
export interface SweepPreflight {
  verdict: Verdict;
  detail: string;
  variant: string;
  warning?: string | undefined;
}

export interface SweepDeps {
  /** Runs one job; throws BridgeError. The caller adds timeoutSeconds, onOk and onResult. */
  runJob: (req: Request) => Promise<JobResult>;
  /** null = allowed, else the rule that refuses it. */
  allowed: (req: Request) => string | null;
  /** The pre-flight of one job (ECU and job name; the arguments do not change it). Never throws. */
  preflight: (req: { ecu: string; job: string }) => Promise<SweepPreflight>;
  now: () => number;
  sessionStartedAt: () => number | null;
  /** ISO start of the current car session, recorded in state.sessions. */
  sessionStart: () => string | null;
  store: Pick<SweepStore, "save">;
  expectedSilent: readonly SilentEcu[];
  stopBelowVolts: number;
}

export interface SweepOptions {
  details: boolean;
  includeInfoMemory: boolean;
  /** Seconds this call may use, 10–30. */
  budgetSeconds: number;
  /** When the ediabas_sweep handler started (ms); the budget runs from here (default: now). */
  startedAt?: number;
}

export interface SweepCallResult {
  state: SweepState;
  lines: string[];
  /** Why this call stopped early; null when the sweep finished (state.stopped then says "done"). */
  stop: { reason: string; final: boolean } | null;
  finished: boolean;
  /** Every successful read, the voltage reads included. */
  reads: JobResult[];
}

/** True when a job error is EDIABAS's "no answer" (IFH-0009): the module is silent. */
export function isNoAnswer(e: BridgeError): boolean {
  return isNoAnswerError({ code: e.code, message: e.message, details: e.details });
}

/** After one of these, the sweep stops for good: it must be restarted once the cause is dealt with. */
const FINAL_CODES: ReadonlySet<string> = new Set([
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

const CALL_AGAIN = "call ediabas_sweep again.";
const IGNITION_OFF = "ignition off; resume another day or after charging.";
const RESTART = "final: the sweep must be restarted (restart: true) once the cause is dealt with.";

const VOLTAGE: Request = { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE" };
const VOLT_FIELD = "STAT_UBATT_IBS_WERT";
const VOLTAGE_NAME = `the battery voltage read (${VOLTAGE.ecu} ${VOLTAGE.job})`;

interface Stop {
  reason: string;
  final: boolean;
  advice: string;
  /** How codes left undetailed by this stop are labelled. */
  label: string;
}

type Sent = { stop: Stop } | { result: JobResult } | { error: BridgeError };

const up = (s: string) => s.toUpperCase();

function finalStop(e: BridgeError, req: Request): Stop {
  return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${cleanName(req.ecu)} ${req.job})`, final: true, advice: RESTART, label: "stopped" };
}

/** The stop an error forces (final, or not-sent), or null when the sweep carries on. */
function errorStop(e: BridgeError, req: Request): Stop | null {
  if (FINAL_CODES.has(e.code)) return finalStop(e, req);
  if (NOT_SENT_CODES.has(e.code)) {
    return { reason: `${errorText(e.code, cleanText(e.message, 300))} (${cleanName(req.ecu)} ${req.job}; it did not reach the car)`, final: false, advice: `deal with the cause (vm_health), then ${CALL_AGAIN}`, label: "stopped" };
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

/** The present/stored word for a fault in the module line: "present now", "stored", or the phrase as faultStatus gives it. */
function shortPresence(set: ResultSet): string | undefined {
  const p = faultStatus(set).presence;
  if (p === undefined) return undefined;
  if (p.startsWith("present now")) return "present now";
  if (p.startsWith("not present now") && p.includes("stored")) return "stored";
  return p;
}

/** The fault sets of an FS_LESEN read: each code once, in order, with its state. */
function faultList(r: JobResult): { code: string; state?: string }[] {
  const out: { code: string; state?: string }[] = [];
  for (const set of r.sets) {
    if (!isFaultSet(set)) continue;
    const num = faultCodeOf(set);
    const key = findKey(set, "F_ORT_NR");
    const code = num !== undefined ? faultCode(num) : key !== undefined ? faultCode(set[key]) : "(no code)";
    if (out.some((f) => f.code === code)) continue;
    const state = shortPresence(set);
    out.push(state === undefined ? { code } : { code, state });
  }
  return out;
}

/**
 * Runs the sweep in `state` (already chosen by `decide`) until it is done or a stop rule fires;
 * mutates and returns it, saving after every module and on the stop. Throws (nothing sent)
 * when budgetSeconds is not 10–30, no car session is running or the stop voltage is not set,
 * and (nothing else sent) when the first voltage read is refused, fails or has no
 * STAT_UBATT_IBS_WERT; a final-class failure there also marks the sweep stopped for good.
 */
export async function sweepCall(deps: SweepDeps, state: SweepState, o: SweepOptions): Promise<SweepCallResult> {
  const started = o.startedAt ?? deps.now();
  if (!Number.isFinite(o.budgetSeconds) || o.budgetSeconds < 10 || o.budgetSeconds > 30) {
    throw new BridgeError("invalid_arguments", "budgetSeconds must be a number from 10 to 30. Nothing was sent.");
  }
  const budgetMs = o.budgetSeconds * 1000;
  const jobMs = SWEEP_JOB_TIMEOUT_SECONDS * 1000;
  if (!Number.isFinite(deps.stopBelowVolts)) {
    throw new BridgeError("config_error", "battery.sweepStopBelowVolts is not set in config.local.json: the sweep needs it to stop on a low battery. Nothing was sent.");
  }
  if (deps.sessionStartedAt() === null) {
    throw new BridgeError(
      "invalid_arguments",
      "The sweep starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ediabas_sweep. Nothing was sent.",
    );
  }

  const lines: string[] = [];
  const reads: JobResult[] = [];
  let sinceVoltage = 0;
  let stop: Stop | null = null;
  const iso = () => new Date(deps.now()).toISOString();

  /** The stop that the next request would trigger, or null. */
  const check = (): Stop | null => {
    const t = deps.now();
    const s = deps.sessionStartedAt();
    if (s === null) return { reason: "no car session (no read from the car in the last 5 min)", final: false, advice: `run ediabas_vehicle_status, then ${CALL_AGAIN}`, label: "no car session" };
    if (t - s + jobMs > SWEEP_SESSION_LIMIT_MS) return { reason: "car session at 10 min", final: false, advice: IGNITION_OFF, label: "car session limit" };
    if (t - started + jobMs > budgetMs) return { reason: "time budget", final: false, advice: CALL_AGAIN, label: "budget" };
    return null;
  };

  /** Every request to the car goes through here. */
  const send = async (req: Request): Promise<Sent> => {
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

  /** The voltage gate. At the first gate a refusal or a failed read throws; later ones stop. */
  const gate = async (first: boolean): Promise<Stop | null> => {
    const rule = deps.allowed(VOLTAGE);
    if (rule !== null) {
      if (first) {
        const e = new BridgeError("job_not_allowed", `The sweep did not start: ${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule}). Nothing was sent.`);
        e.rule = rule;
        throw e;
      }
      return { reason: `${VOLTAGE_NAME} is not allowed by the job policy (rule ${rule})`, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    const latch = await latches(VOLTAGE);
    if (latch !== null) {
      const why = `${VOLTAGE_NAME} would latch the agent's telegram gate: ${latch}`;
      if (first) throw new BridgeError("job_would_latch", `The sweep did not start: ${why}. Nothing was sent.`);
      return { reason: errorText("job_would_latch", why), final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    const out = await send(VOLTAGE);
    if ("stop" in out) return out.stop;
    if ("error" in out) {
      const e = out.error;
      if (first) {
        // A final-class error ends this sweep: the next call is refused until restart: true.
        if (FINAL_CODES.has(e.code)) {
          state.stopped = { at: iso(), reason: finalStop(e, VOLTAGE).reason, final: true };
          deps.store.save(state);
        }
        const t = new BridgeError(e.code, `The sweep did not start: ${VOLTAGE_NAME} failed: ${cleanText(e.message, 300)} Nothing else was sent.`);
        t.details = e.details;
        t.rule = e.rule;
        throw t;
      }
      const forced = errorStop(e, VOLTAGE);
      if (forced) return forced;
      return { reason: `${VOLTAGE_NAME} failed: ${errorText(e.code, cleanText(e.message, 300))}`, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    const v = voltsOf(out.result);
    if (v === null) {
      const why = `${VOLTAGE_NAME} gave no ${VOLT_FIELD} (${jobStatusText(out.result.jobStatus)})`;
      if (first) throw new BridgeError("invalid_arguments", `The sweep did not start: ${why}. Nothing else was sent.`);
      return { reason: why, final: false, advice: IGNITION_OFF, label: "stopped" };
    }
    lines.push(`Battery (${VOLT_FIELD}): ${v} V at ${localTime(new Date(deps.now()))}`);
    sinceVoltage = 0;
    if (v < deps.stopBelowVolts) return { reason: `battery ${v} V is below ${deps.stopBelowVolts} V (battery.sweepStopBelowVolts)`, final: false, advice: IGNITION_OFF, label: "stopped" };
    return null;
  };

  const mark = (ecu: string, outcome: Outcome, extra: { code?: string; variant?: string | null; faults?: string[] } = {}) => {
    state.done[up(ecu)] = { at: iso(), outcome, ...extra };
    deps.store.save(state);
  };

  // The modules left, in list order with last sweep's silent ones last, and what to do with each.
  const lastSilent = new Set(state.previousSilent.map(up));
  const seen = new Set<string>();
  const todo = state.list.filter((m) => {
    const k = up(m.ecu);
    if (state.done[k] !== undefined || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const ordered = [...todo.filter((m) => !lastSilent.has(up(m.ecu))), ...todo.filter((m) => lastSilent.has(up(m.ecu)))];
  const plan = ordered.map((m: ExpectedModule) => {
    const skip = deps.expectedSilent.find((s) => up(s.ecu) === up(m.ecu));
    if (skip) return { m, skip: skip.reason };
    return { m, refused: deps.allowed({ ecu: m.ecu, job: "FS_LESEN" }) };
  });

  if (plan.some((p) => p.skip === undefined && p.refused === null)) {
    stop = await gate(true);
    // The sweep has read in this car session once the first gate has passed.
    const start = stop === null ? deps.sessionStart() : null;
    if (start !== null && !state.sessions.includes(start)) state.sessions.push(start);
  }

  for (const p of plan) {
    if (stop) break;
    const ecu = p.m.ecu;
    const name = cleanName(ecu);
    if (p.skip !== undefined) {
      lines.push(`${name}: skipped: ${cleanText(p.skip, 200)} (expectedSilent in config.local.json)`);
      mark(ecu, "skipped");
      continue;
    }
    if (p.refused) {
      lines.push(`${name}: ${errorText("job_not_allowed", `FS_LESEN is not allowed by the job policy`)} (rule ${cleanName(p.refused)})`);
      mark(ecu, "error", { code: "job_not_allowed" });
      continue;
    }
    if (sinceVoltage >= VOLTAGE_EVERY) {
      stop = await gate(false);
      if (stop) break;
    }

    const fsReq = { ecu, job: "FS_LESEN" };
    const fsLatch = await latches(fsReq);
    if (fsLatch !== null) {
      lines.push(`${name}: ${errorText("job_would_latch", fsLatch)}`);
      mark(ecu, "error", { code: "job_would_latch" });
      continue;
    }
    const fs = await send(fsReq);
    if ("stop" in fs) {
      stop = fs.stop;
      break;
    }
    sinceVoltage++;
    if ("error" in fs) {
      const e = fs.error;
      if (isNoAnswer(e)) {
        lines.push(`${name}: silent (no answer)`);
        mark(ecu, "silent", { code: e.code });
        continue;
      }
      const forced = errorStop(e, fsReq);
      if (forced && !forced.final) {
        // Nothing reached the car: the module stays to do.
        stop = forced;
        break;
      }
      lines.push(`${name}: ${errorText(e.code, cleanText(e.message, 300))}`);
      mark(ecu, "error", { code: e.code });
      stop = forced;
      continue;
    }
    const r = fs.result;
    const variant = r.variant ?? null;
    if (r.jobStatus !== "OKAY") {
      lines.push(`${name}: FS_LESEN ended with ${jobStatusText(r.jobStatus)}`);
      mark(ecu, "error", { code: "job_status", variant });
      continue;
    }

    const found = faultList(r);
    const notes: string[] = [];
    let info: JobResult | null = null;

    if (o.includeInfoMemory) {
      const isReq = { ecu, job: "IS_LESEN" };
      const rule = deps.allowed(isReq);
      const latch = rule === null ? await latches(isReq) : null;
      if (rule !== null) notes.push(`info memory not read (IS_LESEN not allowed, rule ${cleanName(rule)})`);
      else if (latch !== null) notes.push(`info memory not read (${errorText("job_would_latch", latch)})`);
      else {
        const out = await send(isReq);
        if ("stop" in out) {
          stop = out.stop;
          notes.push(`info memory not read (${out.stop.label})`);
        } else if ("error" in out) {
          const e = out.error;
          const forced = errorStop(e, isReq);
          if (forced) {
            stop = forced;
            notes.push(`info memory: ${errorText(e.code, cleanText(e.message, 200))}`);
          } else if (isNoAnswer(e)) notes.push("no info memory (IS_LESEN not answered)");
          else notes.push(`info memory: ${errorText(e.code, cleanText(e.message, 200))}`);
        } else if (out.result.jobStatus !== "OKAY") notes.push(`info memory: IS_LESEN ended with ${jobStatusText(out.result.jobStatus)}`);
        else {
          info = out.result;
          const entries = faultList(info);
          notes.push(entries.length ? `info memory: ${plural(entries.length, "entry", "entries")} (${entries.map((f) => f.code).join(", ")})` : "info memory: none");
        }
      }
    }

    if (o.details) {
      const wanted = [
        ...detailCodes({ ok: true, result: r }).map((code) => ({ job: "FS_LESEN_DETAIL", code })),
        ...(info ? detailCodes({ ok: true, result: info }).map((code) => ({ job: "IS_LESEN_DETAIL", code })) : []),
      ];
      const left = new Map<string, number[]>();
      const leave = (label: string, code: number) => left.set(label, [...(left.get(label) ?? []), code]);
      for (const { code } of wanted.slice(MAX_DETAILS)) leave(`more than ${MAX_DETAILS}`, code);
      for (const { job, code } of wanted.slice(0, MAX_DETAILS)) {
        if (stop) {
          leave(stop.label, code);
          continue;
        }
        const req = { ecu, job, args: String(code) };
        const rule = deps.allowed(req);
        if (rule !== null) {
          leave(`${job} not allowed, rule ${cleanName(rule)}`, code);
          continue;
        }
        if ((await latches(req)) !== null) {
          leave(`${job}: [job_would_latch]`, code);
          continue;
        }
        const out = await send(req);
        if ("stop" in out) {
          stop = out.stop;
          leave(stop.label, code);
        } else if ("error" in out) {
          notes.push(`detail ${faultCode(code)}: ${errorText(out.error.code, cleanText(out.error.message, 200))}`);
          stop = errorStop(out.error, req);
        }
      }
      for (const [label, codes] of left) notes.push(`not detailed (${label}): ${codes.map(faultCode).join(", ")}`);
    }

    const summary = found.length ? `${plural(found.length, "fault")} (${found.map((f) => (f.state ? `${f.code} ${f.state}` : f.code)).join(", ")})` : "no faults";
    lines.push(`${name}: ${summary}${notes.map((n) => `; ${n}`).join("")}`);
    mark(ecu, "read", { variant, faults: found.map((f) => f.code) });
  }

  const total = state.list.length;
  const swept = state.list.filter((m) => state.done[up(m.ecu)] !== undefined).length;
  const finished = stop === null;
  state.stopped = finished ? { at: iso(), reason: "done", final: true } : { at: iso(), reason: stop!.reason, final: stop!.final };
  deps.store.save(state);
  lines.push(`Swept ${swept} of ${total} (${total - swept} left).`);
  lines.push(finished ? "Sweep finished: every module on the list is done." : `Stopped: ${stop!.reason} — ${stop!.advice}`);
  return { state, lines, stop: finished ? null : { reason: stop!.reason, final: stop!.final }, finished, reads };
}
