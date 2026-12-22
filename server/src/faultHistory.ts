import { readFileSync } from "node:fs";
import { BridgeError } from "./errors.js";
import { faultCodeOf, findKey, isFaultSet } from "./formatEdiabas.js";
import { group, kmKeys, localTime, plural } from "./formatCommon.js";
import { isNoStamp, stampText, type OdometerOffsets } from "./mileage.js";
import { entries, freqText } from "./sessionDiff.js";
import type { SessionSnapshot, SnapshotRead } from "./snapshotStore.js";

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
  /** The row without the "gone" suffix. */
  text: string;
}

const newer = (a: SnapshotRead | undefined, b: SnapshotRead): SnapshotRead => (a && Date.parse(a.at) > Date.parse(b.at) ? a : b);

/** Whether a stored read counts for `ecu`: its variant is `ecu`, or it has none and it was sent to `ecu`. */
const isModule = (r: SnapshotRead, ecu: string): boolean => (r.variant ? r.variant : r.ecu).toUpperCase() === ecu;

/** The newest read of `job` with `args` that counts for `ecu` in a session. */
function readOf(s: SessionSnapshot, ecu: string, job: string, args: string): SnapshotRead | undefined {
  let found: SnapshotRead | undefined;
  for (const r of Object.values(s.reads)) if (r.job.toUpperCase() === job && r.args === args && isModule(r, ecu)) found = newer(found, r);
  return found;
}

const hex = (code: number): string => code.toString(16).toUpperCase().padStart(4, "0");
const day = (iso: string): string => localTime(new Date(iso)).slice(0, 10);

/** The first km field of the detail read's fault set for `code`, as the module's own km. */
function detailValues(detail: SnapshotRead | undefined, code: number): { freq?: unknown; km?: number } {
  const set = detail?.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code);
  if (!set) return {};
  const fk = findKey(set, "F_HFK");
  const km = [...kmKeys(set)].map((k) => set[k]).find((v): v is number => typeof v === "number" && !isNoStamp(v));
  return { ...(fk !== undefined ? { freq: set[fk] } : {}), ...(km !== undefined ? { km } : {}) };
}

/** The dash's reading in the same session (KOMB60 STATUS_GWSZ_ANZEIGE), when it was read. */
function dashOf(s: SessionSnapshot): number | undefined {
  const r = Object.values(s.reads).find((x) => x.job.toUpperCase() === "STATUS_GWSZ_ANZEIGE" && x.args === "" && [x.ecu, x.variant].some((n) => n?.toUpperCase() === "KOMB60"));
  for (const set of r?.sets ?? []) for (const [k, v] of Object.entries(set)) if (k.toUpperCase() === "STAT_GWSZ_ANZEIGE_WERT" && typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}

/** The codes of `ecu` in the seed and in the sessions' list reads of `listJob`. */
function codesOf(ecu: string, listJob: string, seed: SeedEntry[], sessions: SessionSnapshot[]): Set<number> {
  const out = new Set<number>();
  for (const e of seed) if (e.ecu === ecu) out.add(parseInt(e.code, 16));
  for (const s of sessions) {
    const r = readOf(s, ecu, listJob, "");
    if (r) for (const e of entries(r)) if (e.code !== undefined) out.add(e.code);
  }
  return out;
}

/** The block of one code on one module: header, rows, and the not-read line. */
function block(
  ecu: string,
  code: number,
  jobs: { list: string; detail: string },
  seed: SeedEntry[],
  sessions: SessionSnapshot[],
  offsets: OdometerOffsets,
): { lines: string[]; activity: string; } {
  const rows: Row[] = [];
  const notRead: string[] = [];
  let text: string | undefined;
  let seedNote: string | undefined;
  for (const e of seed) {
    if (e.ecu !== ecu || parseInt(e.code, 16) !== code) continue;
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
  for (const s of sessions) {
    const list = readOf(s, ecu, jobs.list, "");
    if (!list) {
      notRead.push(day(s.start));
      continue;
    }
    const entry = entries(list).find((x) => x.code === code);
    const when = localTime(new Date(s.start));
    const head = `${when.slice(0, 16)} | bridge session ${when}`;
    if (!entry) {
      rows.push({ date: day(s.start), seed: false, inMemory: false, text: `${head} | not in memory at this read | frequency — | —` });
      continue;
    }
    text = entry.text;
    const d = detailValues(readOf(s, ecu, jobs.detail, String(code)), code);
    const freq = d.freq ?? entry.freq;
    const present = entry.presence ?? "in memory";
    const mileage = d.km !== undefined ? stampText(d.km, ecu, offsets, dashOf(s)) : "—";
    rows.push({ date: day(s.start), seed: false, inMemory: true, text: `${head} | ${present} | frequency ${freq === undefined ? "—" : freqText(freq)} | ${mileage}` });
  }
  // Stable: a seed row sorts before a bridge row on the same date.
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : Number(b.seed) - Number(a.seed)));
  const lines = [`${ecu} ${hex(code)} — ${text ?? seedNote ?? "(no text)"}`];
  let last: Row | undefined;
  for (const r of rows) {
    const gone = last?.inMemory && !r.inMemory && !r.seed;
    lines.push(`  ${r.text}${gone ? ` (gone since ${last!.date}; cleared or self-healed — the read does not say which)` : ""}`);
    last = r;
  }
  if (notRead.length) lines.push(`  not read in ${plural(notRead.length, "session")} (${notRead.join(", ")})`);
  const seen = rows.filter((r) => r.inMemory || r.seed).map((r) => r.date);
  return { lines, activity: seen.length ? seen[seen.length - 1]! : "" };
}

/** The history of one memory (fault or info) for the query: one block per module and code. */
function memory(q: HistoryQuery, code: number | undefined, jobs: { list: string; detail: string }, seed: SeedEntry[], sessions: SessionSnapshot[], offsets: OdometerOffsets): string[] {
  const ecus = new Set<string>();
  if (q.ecu) ecus.add(q.ecu.trim().toUpperCase());
  else {
    for (const e of seed) if (parseInt(e.code, 16) === code) ecus.add(e.ecu);
    for (const s of sessions)
      for (const r of Object.values(s.reads)) if (r.job.toUpperCase() === jobs.list && r.args === "") ecus.add((r.variant ?? r.ecu).toUpperCase());
  }
  const blocks: { lines: string[]; activity: string; ecu: string; code: number }[] = [];
  for (const ecu of [...ecus].sort()) {
    const codes = code !== undefined ? [code] : [...codesOf(ecu, jobs.list, seed, sessions)];
    for (const c of codes) {
      const b = block(ecu, c, jobs, seed, sessions, offsets);
      // Searching by code only: a module that never had the code is not a block.
      if (code !== undefined && !q.ecu && !b.activity) continue;
      blocks.push({ ...b, ecu, code: c });
    }
  }
  blocks.sort((a, b) => (a.activity < b.activity ? 1 : a.activity > b.activity ? -1 : a.ecu === b.ecu ? a.code - b.code : a.ecu < b.ecu ? -1 : 1));
  return blocks.flatMap((b, i) => (i ? ["", ...b.lines] : b.lines));
}

/** For a module with no fault history: how many sessions read its fault memory, and which did not. `sessions` oldest first. */
function readCount(ecu: string, sessions: SessionSnapshot[]): string {
  const read = sessions.filter((s) => readOf(s, ecu, "FS_LESEN", "") !== undefined).length;
  if (read === 0) return `${ecu}: not read in any stored session`;
  const notRead = sessions.filter((s) => readOf(s, ecu, "FS_LESEN", "") === undefined).map((s) => day(s.start));
  return `${ecu}: read in ${plural(read, "session")}, no faults stored${notRead.length ? `; not read in ${plural(notRead.length, "session")} (${notRead.join(", ")})` : ""}`;
}

/**
 * Per fault code, one timeline across the seed and every stored session. `seed` is readSeed's
 * answer for `seedPath`; an unusable seed is named on the first line and the bridge reads still print.
 */
export function faultHistory(q: HistoryQuery, seed: ReturnType<typeof readSeed>, seedPath: string, sessions: SessionSnapshot[], offsets: OdometerOffsets): string {
  if (!q.ecu?.trim() && !q.code?.trim()) throw new BridgeError("invalid_arguments", "Give an ecu, a code, or both.");
  let code: number | undefined;
  if (q.code?.trim()) {
    if (!/^(0x)?[0-9a-f]{1,6}$/i.test(q.code.trim())) throw new BridgeError("invalid_arguments", `code "${q.code}" is not hex (for example 9317).`);
    code = parseInt(q.code.trim().replace(/^0x/i, ""), 16);
  }
  const query = q.ecu?.trim() ? { ...q, ecu: q.ecu.trim() } : { ...q };
  const out: string[] = [];
  if (seed && "error" in seed) out.push(`seed file not used: ${seedPath}: ${seed.error}`);
  const seedRows = seed && "entries" in seed ? seed.entries : [];
  const ordered = [...sessions].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const fault = memory(query, code, { list: "FS_LESEN", detail: "FS_LESEN_DETAIL" }, seedRows, ordered, offsets);
  out.push(...(fault.length ? fault : code === undefined && query.ecu ? [readCount(query.ecu.toUpperCase(), ordered)] : ["No fault history found for this ecu/code in the seed file or the stored car sessions."]));
  if (q.includeInfoMemory) {
    const info = memory(query, code, { list: "IS_LESEN", detail: "IS_LESEN_DETAIL" }, [], ordered, offsets);
    out.push("", "info memory", ...(info.length ? info : ["  none found"]));
  }
  return out.join("\n");
}
