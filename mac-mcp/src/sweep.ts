import type { JobResult } from "./agentClient.js";
import { createCarLoop, errorStop, type CarLoopPreflight, type Request, type Stop } from "./carLoop.js";
import { BridgeError, cleanText, errorText } from "./errors.js";
import type { ExpectedModule } from "./faTrc.js";
import { faultStatus } from "./faultStatus.js";
import { cleanName, jobStatusText, plural, type ResultSet } from "./formatCommon.js";
import { detailCodes, faultCode, faultCodeOf, findKey, isFaultSet, isNoAnswerError, MAX_DETAILS, type SilentEcu } from "./formatEdiabas.js";
import type { Outcome, SweepState, SweepStore } from "./sweepState.js";

/**
 * One call of the whole-car fault sweep (spec "#4 ediabas_sweep"): reads FS_LESEN module by
 * module, with a battery voltage gate before the first and after every VOLTAGE_EVERY modules,
 * until the list is done or a stop rule fires. This sends to the car without per-read approval,
 * so every request goes through the car loop's `send` (carLoop.ts), which runs the pre-flight and
 * checks the car-session limit and the time budget first; after any stop nothing more is sent.
 */

/** Each request is counted at this worst case against the budget and the car-session limit. */
export const SWEEP_JOB_TIMEOUT_SECONDS = 10;
/** The voltage is read again after this many modules sent. */
export const VOLTAGE_EVERY = 6;
/** The sweep stops before a request that would take the car session past this. */
export const SWEEP_SESSION_LIMIT_MS = 10 * 60_000;

/** The pre-flight telegram check of one job (see carLoop.ts). */
export type SweepPreflight = CarLoopPreflight;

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

const up = (s: string) => s.toUpperCase();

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

/** The modules not yet done, each once, in list order with the last run's silent ones last (sweep and census). */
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
  if (!Number.isFinite(deps.stopBelowVolts)) {
    throw new BridgeError("config_error", "battery.sweepStopBelowVolts is not set in config.local.json: the sweep needs it to stop on a low battery. Nothing was sent.");
  }
  if (deps.sessionStartedAt() === null) {
    throw new BridgeError(
      "invalid_arguments",
      "The sweep starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ediabas_sweep. Nothing was sent.",
    );
  }

  const loop = createCarLoop(deps, { budgetSeconds: o.budgetSeconds, startedAt: started, jobTimeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS, sessionLimitMs: SWEEP_SESSION_LIMIT_MS });
  // One list: the loop's voltage lines and pre-flight warnings interleave with the module lines.
  const { lines, reads, send } = loop;
  let sinceVoltage = 0;
  let stop: Stop | null = null;
  const iso = () => new Date(deps.now()).toISOString();

  // A final-class failure at the first voltage read ends this sweep: the next call is refused until restart: true.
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

  const mark = (ecu: string, outcome: Outcome, extra: { code?: string; variant?: string | null; faults?: string[] } = {}) => {
    state.done[up(ecu)] = { at: iso(), outcome, ...extra };
    deps.store.save(state);
  };

  // The modules left, in list order with last sweep's silent ones last, and what to do with each.
  const plan = modulesLeft(state).map((m: ExpectedModule) => {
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
    const fs = await send(fsReq);
    if ("latched" in fs) {
      lines.push(`${name}: ${errorText("job_would_latch", fs.latched)}`);
      mark(ecu, "error", { code: "job_would_latch" });
      continue;
    }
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
      if (rule !== null) notes.push(`info memory not read (IS_LESEN not allowed, rule ${cleanName(rule)})`);
      else {
        const out = await send(isReq);
        if ("latched" in out) notes.push(`info memory not read (${errorText("job_would_latch", out.latched)})`);
        else if ("stop" in out) {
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
        const out = await send(req);
        if ("latched" in out) leave(`${job}: [job_would_latch]`, code);
        else if ("stop" in out) {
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
