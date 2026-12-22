import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import type { JobResult } from "./apiTypes.js";
import { runModules, SWEEP_JOB_TIMEOUT_SECONDS, SWEEP_SESSION_LIMIT_MS, type LoopWords, type ModuleRunSpec } from "./carLoop.js";
import { cleanText } from "./errors.js";
import type { SweepCallResult, SweepDeps } from "./sweep.js";
import type { SweepState } from "./sweepState.js";

/**
 * The module census (spec 3.1, N12): asks each module on the expected list (the vehicle order +
 * expectedModules, the sweep's list) for IDENT, nothing else, one module at a time. Before it, a
 * fresh census with vehicleOrder.ecu set reads the vehicle order from the car, as the sweep does
 * (tools/moduleRun.ts readOrderFirst). It runs on the module loop it shares with the sweep (carLoop.ts
 * `runModules`): the voltage gate before the first module, the pre-flight before every send, the
 * budget and car-session limits; state in census.json, as the sweep's. A module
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
export const NO_ANSWER = "no answer";
const NO_JOB = "no IDENT job in the SGBD";
const SKIPPED = "skipped (expectedSilent)";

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

/** An OKAY IDENT read: the census's line text after `NAME: ` and its ID_* fields. */
function identRead(r: JobResult): { text: string; fields: Record<string, string> } {
  const fields = identFields(r);
  const nr = fields.ID_BMW_NR;
  return { text: `answered${nr !== undefined ? `, ID_BMW_NR ${nr}` : ""}`, fields };
}

/** The sweep's IDENT read in the same pass (D6), in the census's own texts and fields. */
export const IDENT_ALSO: NonNullable<ModuleRunSpec["also"]> = { job: "IDENT", noAnswerText: NO_ANSWER, noJobText: NO_JOB, onRead: identRead };

/**
 * Runs the census in `state` (already chosen by `decide`) on the module loop it shares with the
 * sweep (carLoop.ts `runModules`): IDENT per module, nothing else. Throws as runModules does
 * (nothing sent).
 */
export async function censusCall(deps: CensusDeps, state: SweepState, o: CensusOptions): Promise<SweepCallResult> {
  return runModules(deps, state, {
    words: CENSUS_WORDS,
    job: "IDENT",
    budgetSeconds: o.budgetSeconds,
    ...(o.startedAt === undefined ? {} : { startedAt: o.startedAt }),
    jobTimeoutSeconds: SWEEP_JOB_TIMEOUT_SECONDS,
    sessionLimitMs: SWEEP_SESSION_LIMIT_MS,
    noAnswerText: NO_ANSWER,
    noJobText: NO_JOB,
    progress: (done, total) => `Census: ${done} of ${total} (${total - done} left).`,
    finishedLine: "Census finished: every module on the list is done.",
    onRead: async (_ecu, r) => {
      const { text, fields } = identRead(r);
      return { text, mark: { fields } };
    },
  });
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
    else if (d.outcome === "no_job") out[k] = { at: d.at, variant, error: NO_JOB };
    else if (d.outcome === "skipped") out[k] = { at: d.at, variant, error: SKIPPED };
    else out[k] = { at: d.at, variant, error: d.code ?? "error" };
  }
  return out;
}

/**
 * The finished census of a sweep with the census (SweepState.census): every module on its list, in
 * list order. A module silent on FS_LESEN is `no answer` and a skipped one skipped, as the census
 * marks them; the rest by its IDENT read (`ident`), as censusRecord maps a census's marks. The
 * variant is the IDENT result's (`ident.variant`), as a census keeps it; an entry without one has
 * none. Each entry's time (`at`) is when the module's FS_LESEN was marked, not its IDENT read.
 */
export function sweepCensusRecord(state: SweepState): CensusRecord {
  const out: CensusRecord = {};
  for (const m of state.list) {
    const k = up(m.ecu);
    const d = state.done[k];
    if (d === undefined || out[k] !== undefined) continue;
    const i = d.ident;
    // The variant is the IDENT result's, as a census stores it (formatCensus compares it), never FS_LESEN's.
    const variant = i?.variant ?? null;
    if (d.outcome === "silent") out[k] = { at: d.at, variant: null, error: NO_ANSWER };
    else if (d.outcome === "skipped") out[k] = { at: d.at, variant: null, error: SKIPPED };
    // Not reached in a finished sweep (every module that answered has its read); named rather than dropped.
    else if (i === undefined) out[k] = { at: d.at, variant: null, error: "IDENT not asked" };
    else if (i.outcome === "read") out[k] = { at: d.at, variant, fields: d.fields ?? {} };
    else if (i.outcome === "silent") out[k] = { at: d.at, variant, error: NO_ANSWER };
    else if (i.outcome === "no_job") out[k] = { at: d.at, variant, error: NO_JOB };
    else out[k] = { at: d.at, variant, error: i.code ?? "error" };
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
 * The census as a table (module → the SGBD's ID_* fields; labels from the settings file beside
 * them, never compared: the rows name the settings file, and a path `settingsName` is given once
 * under the table), a line of who answered, then the changes since `prev`.
 */
export function formatCensus(cur: CensusRecord, prev: CensusRecord | null, labels: Record<string, string>, settingsName = "config.local.json"): string {
  const out: string[] = [];
  out.push(`| Module | ${COLUMNS.map((c) => c.head).join(" | ")} | other |`);
  out.push(`|${" --- |".repeat(COLUMNS.length + 2)}`);
  const label = (ecu: string) => {
    const l = labels[up(ecu)];
    return l === undefined ? [] : [`label ${cell(l)} (${cell(basename(settingsName))})`];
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
  if (settingsName !== basename(settingsName) && Object.keys(cur).some((ecu) => labels[up(ecu)] !== undefined)) {
    out.push("", `Labels from ${cleanText(settingsName, 300)}.`);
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
