import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { JobResult } from "./agentClient.js";
import { createCarLoop, type LoopWords, type Stop } from "./carLoop.js";
import { BridgeError, cleanText, errorText } from "./errors.js";
import { cleanName, jobStatusText } from "./formatCommon.js";
import { isNoAnswer, modulesLeft, SWEEP_JOB_TIMEOUT_SECONDS, SWEEP_SESSION_LIMIT_MS, VOLTAGE_EVERY, type SweepCallResult, type SweepDeps } from "./sweep.js";
import type { Outcome, SweepState } from "./sweepState.js";

/**
 * The module census (spec 3.1, N12): asks each module on the expected list (fa.trc +
 * expectedModules, the sweep's list) for IDENT, nothing else, one module at a time. It runs on
 * the sweep's car loop (carLoop.ts): the voltage gate before the first send, the pre-flight before
 * every send, the budget and car-session limits; state in census.json, as the sweep's. A module
 * that does not answer is "no answer": that is all the bus says, not that it is missing.
 */

export const CENSUS_WORDS: LoopWords = { noun: "census", tool: "ediabas_census" };

/** The census runs on the sweep's dependencies (its store holds census.json). */
export type CensusDeps = SweepDeps;

export interface CensusOptions {
  /** Seconds this call may use, 10–30. */
  budgetSeconds: number;
  /** When the ediabas_census handler started (ms); the budget runs from here (default: now). */
  startedAt?: number;
}

/** One finished census: per ECU (upper case), its IDENT fields, or why there are none. */
export type CensusRecord = Record<string, { at: string; variant: string | null; fields?: Record<string, string>; error?: string }>;

const up = (s: string) => s.toUpperCase();
const NO_ANSWER = "no answer";

/** Every ID_* result of an IDENT read, as text, from the first result set that has any. */
export function identFields(r: JobResult): Record<string, string> {
  for (const set of r.sets) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(set)) {
      if (!/^ID_/i.test(k) || v === null || v === undefined) continue;
      const text = cleanText(typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v), 120);
      if (text !== "") out[k] = text;
    }
    if (Object.keys(out).length) return out;
  }
  return {};
}

/**
 * Runs the census in `state` (already chosen by `decide`) until it is done or a stop rule fires;
 * mutates and returns it, saving after every module and on the stop. Throws (nothing sent) when
 * budgetSeconds is not 10–30, no car session is running or the stop voltage is not set, and
 * (nothing else sent) when the first voltage read is refused, fails or has no reading.
 */
export async function censusCall(deps: CensusDeps, state: SweepState, o: CensusOptions): Promise<SweepCallResult> {
  const started = o.startedAt ?? deps.now();
  if (!Number.isFinite(o.budgetSeconds) || o.budgetSeconds < 10 || o.budgetSeconds > 30) {
    throw new BridgeError("invalid_arguments", "budgetSeconds must be a number from 10 to 30. Nothing was sent.");
  }
  if (!Number.isFinite(deps.stopBelowVolts)) {
    throw new BridgeError("config_error", "battery.sweepStopBelowVolts is not set in config.local.json: the census needs it to stop on a low battery. Nothing was sent.");
  }
  if (deps.sessionStartedAt() === null) {
    throw new BridgeError(
      "invalid_arguments",
      "The census starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ediabas_census. Nothing was sent.",
    );
  }

  const loop = createCarLoop(deps, { words: CENSUS_WORDS, budgetSeconds: o.budgetSeconds, startedAt: started, jobTimeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS, sessionLimitMs: SWEEP_SESSION_LIMIT_MS });
  const { lines, reads, send } = loop;
  let sinceVoltage = 0;
  let stop: Stop | null = null;
  const iso = () => new Date(deps.now()).toISOString();

  const onFinal = (reason: string) => {
    state.stopped = { at: iso(), reason, final: true };
    deps.store.save(state);
  };
  const gate = async (first: boolean): Promise<Stop | null> => {
    const s = await loop.gate(first, onFinal);
    if (s === null) sinceVoltage = 0;
    return s;
  };
  const mark = (ecu: string, outcome: Outcome, extra: { code?: string; variant?: string | null; fields?: Record<string, string> } = {}) => {
    state.done[up(ecu)] = { at: iso(), outcome, ...extra };
    deps.store.save(state);
  };

  const plan = modulesLeft(state).map((m) => {
    const skip = deps.expectedSilent.find((s) => up(s.ecu) === up(m.ecu));
    if (skip) return { m, skip: skip.reason };
    return { m, refused: deps.allowed({ ecu: m.ecu, job: "IDENT" }) };
  });

  // Nothing is sent before the voltage gate has passed.
  if (plan.some((p) => p.skip === undefined && p.refused === null)) {
    stop = await gate(true);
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
      lines.push(`${name}: ${errorText("job_not_allowed", "IDENT is not allowed by the job policy")} (rule ${cleanName(p.refused)})`);
      mark(ecu, "error", { code: "job_not_allowed" });
      continue;
    }
    if (sinceVoltage >= VOLTAGE_EVERY) {
      stop = await gate(false);
      if (stop) break;
    }

    const req = { ecu, job: "IDENT" };
    const out = await send(req);
    if ("latched" in out) {
      lines.push(`${name}: ${errorText("job_would_latch", out.latched)}`);
      mark(ecu, "error", { code: "job_would_latch" });
      continue;
    }
    if ("stop" in out) {
      stop = out.stop;
      break;
    }
    sinceVoltage++;
    if ("error" in out) {
      const e = out.error;
      if (isNoAnswer(e)) {
        lines.push(`${name}: ${NO_ANSWER}`);
        mark(ecu, "silent", { code: e.code });
        continue;
      }
      const forced = loop.errorStop(e, req);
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
    const r = out.result;
    const variant = r.variant ?? null;
    if (r.jobStatus !== "OKAY") {
      lines.push(`${name}: IDENT ended with ${jobStatusText(r.jobStatus)}`);
      mark(ecu, "error", { code: "job_status", variant });
      continue;
    }
    const fields = identFields(r);
    const nr = fields.ID_BMW_NR;
    lines.push(`${name}: answered${nr !== undefined ? `, ID_BMW_NR ${nr}` : ""}`);
    mark(ecu, "read", { variant, fields });
  }

  const total = state.list.length;
  const done = state.list.filter((m) => state.done[up(m.ecu)] !== undefined).length;
  const finished = stop === null;
  state.stopped = finished ? { at: iso(), reason: "done", final: true } : { at: iso(), reason: stop!.reason, final: stop!.final };
  deps.store.save(state);
  lines.push(`Census: ${done} of ${total} (${total - done} left).`);
  lines.push(finished ? "Census finished: every module on the list is done." : `Stopped: ${stop!.reason} — ${stop!.advice}`);
  return { state, lines, stop: finished ? null : { reason: stop!.reason, final: stop!.final }, finished, reads };
}

/** The finished census of `state`: every module on its list, in list order. */
export function censusRecord(state: SweepState): CensusRecord {
  const out: CensusRecord = {};
  for (const m of state.list) {
    const k = up(m.ecu);
    const d = state.done[k];
    if (d === undefined || out[k] !== undefined) continue;
    const variant = d.variant ?? null;
    if (d.outcome === "read") out[k] = { at: d.at, variant, fields: d.fields ?? {} };
    else if (d.outcome === "silent") out[k] = { at: d.at, variant, error: NO_ANSWER };
    else if (d.outcome === "skipped") out[k] = { at: d.at, variant, error: "skipped (expectedSilent)" };
    else out[k] = { at: d.at, variant, error: d.code ?? "error" };
  }
  return out;
}

/** A finished-at time as a file name: `YYYY-MM-DDTHH-mm-ssZ.json`. */
function fileName(finishedAt: string): string {
  return `${finishedAt.replace(/\.\d+Z$/, "Z").replace(/:/g, "-")}.json`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isRecord(v: unknown): v is CensusRecord {
  return isObject(v) && Object.values(v).every((e) => isObject(e) && typeof e.at === "string" && (e.fields === undefined || isObject(e.fields)));
}

/** Finished censuses, one file each under `<dataDir>/census`. Never throws on file errors: it logs and returns null. */
export class CensusStore {
  private readonly dir: string;
  private readonly log: (m: string) => void;

  constructor(dir: string, log: (m: string) => void = () => {}) {
    this.dir = dir;
    this.log = log;
  }

  /** Writes the census (temp file, then rename); its path, or null when it could not be written. */
  save(finishedAt: string, data: CensusRecord): string | null {
    const path = join(this.dir, fileName(finishedAt));
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
      renameSync(tmp, path);
      return path;
    } catch (e) {
      this.log(`warning: could not save the census to ${path} (${(e as Error).message}).`);
      return null;
    }
  }

  /** The newest stored census (finished before `before`, when given); null when there is none. */
  latest(before?: string): CensusRecord | null {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/.test(n));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`warning: could not list ${this.dir} (${(e as Error).message})`);
      return null;
    }
    const limit = before === undefined ? null : fileName(before);
    const candidates = names.filter((n) => limit === null || n < limit).sort();
    for (const n of candidates.reverse()) {
      const path = join(this.dir, n);
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (isRecord(parsed)) return parsed;
      } catch {
        // Not JSON: logged below.
      }
      this.log(`warning: ${path} is not a census; it is skipped.`);
    }
    return null;
  }
}

/** The columns, by the SGBD's field name (a prefix ends in `*`); everything else goes under `other:`. */
const COLUMNS: { head: string; key: string; prefix: boolean }[] = [
  { head: "ID_BMW_NR", key: "ID_BMW_NR", prefix: false },
  { head: "ID_HW_NR", key: "ID_HW_NR", prefix: false },
  { head: "ID_SW_NR*", key: "ID_SW_NR", prefix: true },
  { head: "ID_DATUM*", key: "ID_DATUM", prefix: true },
  { head: "ID_LIEF*", key: "ID_LIEF", prefix: true },
];

const cell = (s: string) => cleanText(s, 120).replace(/\|/g, "/");

/** The column a field belongs to, or -1 (other). */
function columnOf(key: string): number {
  const k = up(key);
  return COLUMNS.findIndex((c) => (c.prefix ? k === c.key || k.startsWith(`${c.key}_`) : k === c.key));
}

/** A column's text: one field's value, or each prefixed field as `<suffix> <value>`, joined. */
function columnText(fields: Record<string, string>, i: number): string {
  const c = COLUMNS[i]!;
  return Object.entries(fields)
    .filter(([k]) => columnOf(k) === i)
    .map(([k, v]) => (up(k) === c.key ? v : `${k.slice(c.key.length + 1)} ${v}`))
    .join(", ");
}

/**
 * The census as a table (module → the SGBD's ID_* fields; labels from config.local.json beside
 * them, never compared), a line of who answered, then the changes since `prev`.
 */
export function formatCensus(cur: CensusRecord, prev: CensusRecord | null, labels: Record<string, string>): string {
  const out: string[] = [];
  out.push(`| Module | ${COLUMNS.map((c) => c.head).join(" | ")} | other |`);
  out.push(`|${" --- |".repeat(COLUMNS.length + 2)}`);
  const label = (ecu: string) => {
    const l = labels[up(ecu)];
    return l === undefined ? [] : [`label ${cell(l)} (config.local.json)`];
  };
  for (const [ecu, e] of Object.entries(cur)) {
    const notes: string[] = [];
    let cols: string[];
    if (e.fields !== undefined && e.error === undefined) {
      cols = COLUMNS.map((_, i) => cell(columnText(e.fields!, i)));
      const other = Object.entries(e.fields).filter(([k]) => columnOf(k) === -1);
      if (other.length) notes.push(`other: ${other.map(([k, v]) => `${cell(k)} ${cell(v)}`).join(", ")}`);
    } else {
      cols = COLUMNS.map(() => "");
      notes.push(e.error === NO_ANSWER ? NO_ANSWER : `not read: ${cell(e.error ?? "error")}`);
    }
    notes.push(...label(ecu));
    out.push(`| ${[cell(ecu), ...cols, notes.join("; ")].join(" | ")} |`);
  }

  const all = Object.keys(cur);
  const answered = all.filter((k) => cur[k]!.error === undefined);
  const silent = all.filter((k) => cur[k]!.error === NO_ANSWER);
  const notRead = all.filter((k) => cur[k]!.error !== undefined && cur[k]!.error !== NO_ANSWER);
  out.push(
    "",
    `Answered ${answered.length} of ${all.length} expected modules` +
      (silent.length ? `; no answer: ${silent.join(", ")}` : "") +
      (notRead.length ? `; not read: ${notRead.map((k) => `${k} (${cell(cur[k]!.error!)})`).join(", ")}` : "") +
      ".",
  );

  out.push("");
  if (prev === null) {
    out.push("Changes since the previous census: no earlier census stored.");
    return out.join("\n");
  }
  const ok = (r: CensusRecord, k: string) => r[k] !== undefined && r[k]!.error === undefined;
  const changes: string[] = [];
  const appeared: string[] = [];
  const wentSilent: string[] = [];
  const notNow: string[] = [];
  for (const k of all) {
    const c = cur[k]!;
    if (ok(cur, k) && ok(prev, k)) {
      const p = prev[k]!;
      if ((p.variant ?? null) !== (c.variant ?? null)) changes.push(`${k} variant ${p.variant ?? "(none)"} → ${c.variant ?? "(none)"}`);
      const cf = c.fields ?? {};
      const pf = p.fields ?? {};
      for (const f of [...new Set([...Object.keys(cf), ...Object.keys(pf)])]) {
        if (cf[f] !== pf[f]) changes.push(`${k} ${cell(f)} ${cell(pf[f] ?? "(none)")} → ${cell(cf[f] ?? "(none)")}`);
      }
    } else if (ok(cur, k)) appeared.push(k);
    else if (ok(prev, k)) {
      if (c.error === NO_ANSWER) wentSilent.push(k);
      else notNow.push(`${k} (${cell(c.error ?? "error")})`);
    }
  }
  const dropped = Object.keys(prev).filter((k) => cur[k] === undefined);
  if (appeared.length) changes.push(`appeared: ${appeared.join(", ")}`);
  if (wentSilent.length) changes.push(`went silent: ${wentSilent.join(", ")}`);
  if (notNow.length) changes.push(`answered before, not read this time: ${notNow.join(", ")}`);
  if (dropped.length) changes.push(`in the previous census, not on this list: ${dropped.join(", ")}`);
  out.push(changes.length ? ["Changes since the previous census:", ...changes].join("\n") : "Changes since the previous census: none.");
  return out.join("\n");
}
