import { readFileSync } from "node:fs";
import { BridgeError } from "./errors.js";
import { findKey } from "./formatEdiabas.js";
import { group, kmKeys, localTime, numberField, plural, type ResultSet } from "./formatCommon.js";
import { isNoStamp, stampText, type OdometerOffsets } from "./mileage.js";
import { detailOf, groupsOf, isFrom, moduleName, nameIn, newestOfEach, readingIn, sameModule, toldApart, type Groups, type Named, type Reading, type Timeline, type Visit } from "./readings.js";
import { entries, freqText } from "./sessionDiff.js";

/**
 * ediabas_fault_history: one timeline per fault code across the hand-kept seed file and every
 * stored car session. Reads only the Mac's own files; nothing is sent to the car. A session where
 * the module was not read is never a row: it is counted on the last line of the code.
 */

/** The seed file's name in the data directory. */
export const SEED_FILE = "fault-history-seed.json";

const STATES = ["present", "stored", "absent", "cleared"] as const;

export interface SeedEntry {
  ecu: string;
  /** Hex, no `0x`, 1-6 digits. */
  code: string;
  /** `YYYY-MM-DD`. */
  date: string;
  state?: (typeof STATES)[number];
  frequency?: number;
  dashMiles?: number;
  note?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function realDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** The reason entry `e` is not valid, or undefined. */
function entryProblem(e: unknown): string | undefined {
  if (!isObject(e)) return "not an object";
  if (typeof e.ecu !== "string" || !e.ecu.trim()) return "ecu missing";
  if (typeof e.code !== "string" || !/^[0-9a-f]{1,6}$/i.test(e.code)) return "code missing or not 1-6 hex digits";
  if (typeof e.date !== "string" || !realDate(e.date)) return "date missing or not a calendar date YYYY-MM-DD";
  if (e.state !== undefined && !(STATES as readonly unknown[]).includes(e.state)) return `state not one of ${STATES.join(", ")}`;
  for (const k of ["frequency", "dashMiles"]) if (e[k] !== undefined && (typeof e[k] !== "number" || !Number.isFinite(e[k]))) return `${k} not a number`;
  if (e.note !== undefined && (typeof e.note !== "string" || e.note.length > 200)) return "note not text of 200 characters or fewer";
  return undefined;
}

/** The seed file: its entries and source, `{ error }` when it cannot be used, null when there is no file. */
export function readSeed(path: string): { entries: SeedEntry[]; source: string } | { error: string } | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { error: `cannot be read: ${(e as Error).message}` };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: "not valid JSON" };
  }
  if (!isObject(data) || data.version !== 1) return { error: "version is not 1" };
  if (!Array.isArray(data.entries)) return { error: "entries is not a list" };
  for (const [i, e] of data.entries.entries()) {
    const problem = entryProblem(e);
    if (problem) return { error: `entry ${i}: ${problem}` };
  }
  const list = (data.entries as SeedEntry[]).map((e) => ({ ...e, ecu: e.ecu.trim().toUpperCase() }));
  return { entries: list, source: typeof data.source === "string" ? data.source : "" };
}

export interface HistoryQuery {
  ecu?: string;
  /** Hex, as the tables print it. */
  code?: string;
  includeInfoMemory: boolean;
}

interface Row {
  /** `YYYY-MM-DD`, for sorting. */
  date: string;
  seed: boolean;
  /** Whether the code was in memory (a seed row: present or stored). */
  inMemory: boolean;
  /** The SGBD that answered; undefined for a seed row, or when the engine did not name it. */
  sgbd?: string | undefined;
  /** The row without the "gone" suffix. */
  text: string;
}

/** One module of the history: its newest read, or the name alone when only the seed has it. */
type Module = Named & Partial<Pick<Reading, "variant">>;

/** The stored sessions, and the group names in every visit: which reads are one module (readings.ts sameModule). */
interface Stored {
  /** Oldest first. */
  sessions: Visit[];
  groups: Groups;
}

/** A hand-kept row as a read sent to the name it gives. */
const seedName = (e: SeedEntry, groups: Groups): Named => nameIn(e.ecu, groups);

/** The newest list read (`job`, no arguments) of the module in a session. */
const listOf = (all: Stored, s: Visit, m: Module, job: string): Reading | undefined => readingIn(s.latest(m, job, "", all.groups));

const hex = (code: number): string => code.toString(16).toUpperCase().padStart(4, "0");
const day = (iso: string): string => localTime(new Date(iso)).slice(0, 10);

/** The frequency of a detail read's fault set, and its first km field as the module's own km. */
function detailValues(set: ResultSet | undefined): { freq?: unknown; km?: number } {
  if (!set) return {};
  const fk = findKey(set, "F_HFK");
  const km = [...kmKeys(set)].map((k) => set[k]).find((v): v is number => typeof v === "number" && !isNoStamp(v));
  return { ...(fk !== undefined ? { freq: set[fk] } : {}), ...(km !== undefined ? { km } : {}) };
}

/** The dash's reading in the same session (KOMB60 STATUS_GWSZ_ANZEIGE), when it was read. */
const dashOf = (s: Visit): number | undefined => numberField(readingIn(s.latest("KOMB60", "STATUS_GWSZ_ANZEIGE"))?.sets ?? [], "STAT_GWSZ_ANZEIGE_WERT")?.value;

/** The codes of the module in the seed and in the sessions' list reads of `listJob`. */
function codesOf(m: Module, listJob: string, seed: SeedEntry[], all: Stored): Set<number> {
  const out = new Set<number>();
  for (const e of seed) if (sameModule(m, seedName(e, all.groups), all.groups)) out.add(parseInt(e.code, 16));
  for (const s of all.sessions) {
    const r = listOf(all, s, m, listJob);
    if (r) for (const e of entries(r)) if (e.code !== undefined) out.add(e.code);
  }
  return out;
}

/** The block of one code on one module: header, rows, and the not-read line. */
function block(
  m: Module,
  code: number,
  jobs: { list: string; detail: string },
  seed: SeedEntry[],
  all: Stored,
  offsets: OdometerOffsets,
): { lines: string[]; activity: string; } {
  const rows: Row[] = [];
  const notRead: string[] = [];
  let text: string | undefined;
  let seedNote: string | undefined;
  for (const e of seed) {
    if (!sameModule(m, seedName(e, all.groups), all.groups) || parseInt(e.code, 16) !== code) continue;
    const parts = [
      e.date,
      "hand-kept",
      e.state ?? "—",
      `frequency ${e.frequency === undefined ? "—" : freqText(e.frequency)}`,
      e.dashMiles !== undefined ? `${group(e.dashMiles)} mi (hand-kept)` : "—",
    ];
    if (e.note) parts.push(e.note);
    if (e.note) seedNote = e.note;
    rows.push({ date: e.date, seed: true, inMemory: e.state === "present" || e.state === "stored", text: parts.join(" | ") });
  }
  for (const s of all.sessions) {
    const list = listOf(all, s, m, jobs.list);
    if (!list) {
      notRead.push(day(s.start));
      continue;
    }
    const entry = entries(list).find((x) => x.code === code);
    const when = localTime(new Date(s.start));
    const head = `${when.slice(0, 16)} | bridge session ${when}`;
    // The group was answered by another SGBD then: a module replaced since.
    const other = m.variant && list.variant !== null && list.module !== m.module ? ` | answered by ${list.module}` : "";
    const sgbd = list.variant === null ? undefined : list.module;
    if (!entry) {
      rows.push({ date: day(s.start), seed: false, inMemory: false, sgbd, text: `${head} | not in memory at this read | frequency — | —${other}` });
      continue;
    }
    text = entry.text;
    const d = detailValues(detailOf(s, list, jobs.detail, code, all.groups)?.set);
    const freq = d.freq ?? entry.freq;
    const present = entry.presence ?? "in memory";
    const mileage = d.km !== undefined ? stampText(d.km, list.module, offsets, dashOf(s)) : "—";
    rows.push({ date: day(s.start), seed: false, inMemory: true, sgbd, text: `${head} | ${present} | frequency ${freq === undefined ? "—" : freqText(freq)} | ${mileage}${other}` });
  }
  // Stable: a seed row sorts before a bridge row on the same date.
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : Number(b.seed) - Number(a.seed)));
  const lines = [`${moduleName(m, all.groups)} ${hex(code)} — ${text ?? seedNote ?? "(no text)"}`];
  let last: Row | undefined;
  for (const r of rows) {
    const gone = last?.inMemory && !r.inMemory && !r.seed;
    const replaced = last?.sgbd !== undefined && r.sgbd !== undefined && last.sgbd !== r.sgbd;
    const why = replaced ? "the module was replaced, or answers under another SGBD" : "cleared or self-healed — the read does not say which";
    lines.push(`  ${r.text}${gone ? ` (gone since ${last!.date}; ${why})` : ""}`);
    last = r;
  }
  if (notRead.length) lines.push(`  ${notReadIn(m, all, notRead)}`);
  const seen = rows.filter((r) => r.inMemory || r.seed).map((r) => r.date);
  return { lines, activity: seen.length ? seen[seen.length - 1]! : "" };
}

/** The modules of `reads` and of the seed rows that name none of them. */
function modulesIn(reads: Reading[], seed: SeedEntry[], groups: Groups): Module[] {
  // A read whose variant is known says which SGBD's codes these are.
  const known = newestOfEach(reads.filter((r) => r.variant !== null), groups);
  const out: Module[] = [...known, ...newestOfEach(reads.filter((r) => r.variant === null && !known.some((k) => sameModule(k, r, groups))), groups)];
  for (const e of seed) if (!out.some((m) => sameModule(m, seedName(e, groups), groups))) out.push(seedName(e, groups));
  return out;
}

/** Whether the module's group names are told apart: a session can then hold a read of it under another name. */
const isApart = (m: Module, all: Stored): boolean => toldApart(m.module, all.groups) !== undefined;

/** `not read in 2 sessions (…)`, and `under this name` for a module told apart; `days`: of the sessions without its read. */
const notReadIn = (m: Module, all: Stored, days: string[]): string => `not read ${isApart(m, all) ? "under this name " : ""}in ${plural(days.length, "session")} (${days.join(", ")})`;

/** The history of one memory (fault or info): one block per module (`asked`, else every one) and code. `shown`: the modules with a block, `without`: those with none. */
function memory(asked: Module[] | undefined, code: number | undefined, jobs: { list: string; detail: string }, seed: SeedEntry[], all: Stored, offsets: OdometerOffsets): { lines: string[]; shown: Module[]; without: Module[] } {
  const modules = asked ?? modulesIn(all.sessions.flatMap((s) => s.readings().filter((r) => r.job === jobs.list && r.args === "")), seed.filter((e) => parseInt(e.code, 16) === code), all.groups);
  const blocks: { lines: string[]; activity: string; name: string; code: number }[] = [];
  for (const m of modules) {
    const codes = code !== undefined ? [code] : [...codesOf(m, jobs.list, seed, all)];
    for (const c of codes) {
      const b = block(m, c, jobs, seed, all, offsets);
      // Searching by code only: a module that never had the code is not a block.
      if (code !== undefined && !asked && !b.activity) continue;
      blocks.push({ ...b, name: moduleName(m, all.groups), code: c });
    }
  }
  blocks.sort((a, b) => (a.activity < b.activity ? 1 : a.activity > b.activity ? -1 : a.name === b.name ? a.code - b.code : a.name < b.name ? -1 : 1));
  const has = (m: Module) => blocks.some((b) => b.name === moduleName(m, all.groups));
  return { lines: blocks.flatMap((b, i) => (i ? ["", ...b.lines] : b.lines)), shown: modules.filter(has), without: modules.filter((m) => !has(m)) };
}

/** For a module with no fault history: how many sessions read its fault memory, and which did not. */
function readCount(m: Module, all: Stored): string {
  const name = moduleName(m, all.groups);
  const notRead = all.sessions.filter((s) => listOf(all, s, m, "FS_LESEN") === undefined).map((s) => day(s.start));
  const read = all.sessions.length - notRead.length;
  if (read === 0) return `${name}: not read ${isApart(m, all) ? "under this name " : ""}in any stored session`;
  return `${name}: read in ${plural(read, "session")}, no faults stored${notRead.length ? `; ${notReadIn(m, all, notRead)}` : ""}`;
}

/**
 * The modules whose history the name `ecu` asks for: those with a read sent to it or answered by it,
 * or `ecu` itself when only the seed, or nothing, has it. `answered`: the names their history is
 * kept under, when `ecu` is a group.
 */
function modulesOf(ecu: string, seed: SeedEntry[], all: Stored): { modules: Module[]; answered: string[]; names: string[] } {
  const reads = all.sessions.flatMap((s) => s.readings()).filter((r) => isFrom(r, ecu));
  const modules = modulesIn(reads, seed.filter((e) => e.ecu === ecu), all.groups);
  const through = reads.filter((r) => r.asked === ecu && r.module !== ecu);
  const sorted = (names: string[]) => [...new Set(names)].sort();
  return {
    modules: modules.length ? modules : [{ asked: ecu, module: ecu }],
    answered: sorted(through.map((r) => r.module)),
    names: sorted(through.map((r) => moduleName(modules.find((m) => sameModule(m, r, all.groups))!, all.groups))),
  };
}

/**
 * Per fault code, one timeline across the seed and every stored session. `seed` is readSeed's
 * answer for `seedPath`; an unusable seed is named on the first line and the bridge reads still print.
 */
export function faultHistory(q: HistoryQuery, seed: ReturnType<typeof readSeed>, seedPath: string, tl: Pick<Timeline, "sessions" | "session" | "visits">, offsets: OdometerOffsets): string {
  if (!q.ecu?.trim() && !q.code?.trim()) throw new BridgeError("invalid_arguments", "Give an ecu, a code, or both.");
  let code: number | undefined;
  if (q.code?.trim()) {
    if (!/^(0x)?[0-9a-f]{1,6}$/i.test(q.code.trim())) throw new BridgeError("invalid_arguments", `code "${q.code}" is not hex (for example 9317).`);
    code = parseInt(q.code.trim().replace(/^0x/i, ""), 16);
  }
  const out: string[] = [];
  if (seed && "error" in seed) out.push(`seed file not used: ${seedPath}: ${seed.error}`);
  const seedRows = seed && "entries" in seed ? seed.entries : [];
  const all: Stored = { sessions: tl.sessions.map((x) => tl.session(x.start)).reverse(), groups: groupsOf(tl.visits()) };
  const asked = q.ecu?.trim().toUpperCase();
  const found = asked ? modulesOf(asked, seedRows, all) : undefined;
  if (found?.answered.length) {
    const that = found.names.join() === found.answered.join() ? "that name" : found.names.join(", ");
    out.push(`${asked}: answered by ${found.answered.join(", ")}; the history is kept under ${that}.`, "");
  }
  const fault = memory(found?.modules, code, { list: "FS_LESEN", detail: "FS_LESEN_DETAIL" }, seedRows, all, offsets);
  const info = q.includeInfoMemory ? memory(found?.modules, code, { list: "IS_LESEN", detail: "IS_LESEN_DETAIL" }, [], all, offsets) : undefined;
  // Whatever was asked for: a block told apart is not the SGBD's whole history.
  const apart = new Set((found?.modules ?? [...fault.shown, ...(info?.shown ?? [])]).flatMap((m) => toldApart(m.module, all.groups)?.what ?? []));
  for (const what of apart) out.push(`${what}: each has a history of its own.`, "");
  // Asked for a module: one with no fault says how often it was read.
  const counts = code === undefined && found ? fault.without.flatMap((m, i) => [...(i || (apart.size && fault.lines.length) ? [""] : []), readCount(m, all)]) : [];
  if (fault.lines.length || counts.length) out.push(...fault.lines, ...counts);
  else out.push("No fault history found for this ecu/code in the seed file or the stored car sessions.");
  if (info) {
    out.push("", "info memory", ...(info.lines.length ? info.lines : ["  none found"]));
  }
  return out.join("\n");
}
