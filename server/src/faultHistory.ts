import { readFileSync } from "node:fs";
import { BridgeError } from "./errors.js";
import { findKey } from "./formatEdiabas.js";
import { group, kmKeys, localTime, numberField, plural, type ResultSet } from "./formatCommon.js";
import { isNoStamp, stampText, type OdometerOffsets } from "./mileage.js";
import { detailOf, newestOf, type Reading, type Visit } from "./readings.js";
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
  /** The row without the "gone" suffix. */
  text: string;
}

/** The newest list read (`job`, no arguments) of the module `ecu` in a session; a read through its group is the module's. */
const listOf = (s: Visit, ecu: string, job: string): Reading | undefined => newestOf(s.readings().filter((r) => r.job === job && r.args === "" && r.module === ecu));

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
const dashOf = (s: Visit): number | undefined => numberField(s.latest("KOMB60", "STATUS_GWSZ_ANZEIGE")?.sets ?? [], "STAT_GWSZ_ANZEIGE_WERT")?.value;

/** The codes of `ecu` in the seed and in the sessions' list reads of `listJob`. */
function codesOf(ecu: string, listJob: string, seed: SeedEntry[], sessions: Visit[]): Set<number> {
  const out = new Set<number>();
  for (const e of seed) if (e.ecu === ecu) out.add(parseInt(e.code, 16));
  for (const s of sessions) {
    const r = listOf(s, ecu, listJob);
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
  sessions: Visit[],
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
    const list = listOf(s, ecu, jobs.list);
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
    const d = detailValues(detailOf(s, list, jobs.detail, code)?.set);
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

/** The history of one memory (fault or info): one block per module (`ecus`, else every one) and code. */
function memory(q: { ecus: string[] | undefined }, code: number | undefined, jobs: { list: string; detail: string }, seed: SeedEntry[], sessions: Visit[], offsets: OdometerOffsets): string[] {
  const ecus = new Set<string>(q.ecus);
  if (!q.ecus) {
    for (const e of seed) if (parseInt(e.code, 16) === code) ecus.add(e.ecu);
    for (const s of sessions)
      for (const r of s.readings()) if (r.job === jobs.list && r.args === "") ecus.add(r.module);
  }
  const blocks: { lines: string[]; activity: string; ecu: string; code: number }[] = [];
  for (const ecu of [...ecus].sort()) {
    const codes = code !== undefined ? [code] : [...codesOf(ecu, jobs.list, seed, sessions)];
    for (const c of codes) {
      const b = block(ecu, c, jobs, seed, sessions, offsets);
      // Searching by code only: a module that never had the code is not a block.
      if (code !== undefined && !q.ecus && !b.activity) continue;
      blocks.push({ ...b, ecu, code: c });
    }
  }
  blocks.sort((a, b) => (a.activity < b.activity ? 1 : a.activity > b.activity ? -1 : a.ecu === b.ecu ? a.code - b.code : a.ecu < b.ecu ? -1 : 1));
  return blocks.flatMap((b, i) => (i ? ["", ...b.lines] : b.lines));
}

/** For a module with no fault history: how many sessions read its fault memory, and which did not. `sessions` oldest first. */
function readCount(ecu: string, sessions: Visit[]): string {
  const read = sessions.filter((s) => listOf(s, ecu, "FS_LESEN") !== undefined).length;
  if (read === 0) return `${ecu}: not read in any stored session`;
  const notRead = sessions.filter((s) => listOf(s, ecu, "FS_LESEN") === undefined).map((s) => day(s.start));
  return `${ecu}: read in ${plural(read, "session")}, no faults stored${notRead.length ? `; not read in ${plural(notRead.length, "session")} (${notRead.join(", ")})` : ""}`;
}

/**
 * The modules whose history `ecu` asks for: those that answered reads sent to it as a group, and
 * `ecu` itself when a read or the seed has it, or when no module answered.
 */
function modulesOf(ecu: string, seed: SeedEntry[], sessions: Visit[]): { ecus: string[]; answered: string[] } {
  const reads = sessions.flatMap((s) => s.readings());
  const answered = [...new Set(reads.flatMap((r) => (r.asked === ecu && r.module !== ecu ? [r.module] : [])))].sort();
  const own = !answered.length || reads.some((r) => r.module === ecu) || seed.some((e) => e.ecu === ecu);
  return { ecus: [...answered, ...(own ? [ecu] : [])], answered };
}

/**
 * Per fault code, one timeline across the seed and every stored session. `seed` is readSeed's
 * answer for `seedPath`; an unusable seed is named on the first line and the bridge reads still print.
 */
export function faultHistory(q: HistoryQuery, seed: ReturnType<typeof readSeed>, seedPath: string, sessions: Visit[], offsets: OdometerOffsets): string {
  if (!q.ecu?.trim() && !q.code?.trim()) throw new BridgeError("invalid_arguments", "Give an ecu, a code, or both.");
  let code: number | undefined;
  if (q.code?.trim()) {
    if (!/^(0x)?[0-9a-f]{1,6}$/i.test(q.code.trim())) throw new BridgeError("invalid_arguments", `code "${q.code}" is not hex (for example 9317).`);
    code = parseInt(q.code.trim().replace(/^0x/i, ""), 16);
  }
  const out: string[] = [];
  if (seed && "error" in seed) out.push(`seed file not used: ${seedPath}: ${seed.error}`);
  const seedRows = seed && "entries" in seed ? seed.entries : [];
  const ordered = [...sessions].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const asked = q.ecu?.trim().toUpperCase();
  const modules = asked ? modulesOf(asked, seedRows, ordered) : undefined;
  if (modules?.answered.length) out.push(`${asked}: answered by ${modules.answered.join(", ")}; the history is kept under that name.`, "");
  const query = { ecus: modules?.ecus };
  const fault = memory(query, code, { list: "FS_LESEN", detail: "FS_LESEN_DETAIL" }, seedRows, ordered, offsets);
  out.push(...(fault.length ? fault : code === undefined && modules ? modules.ecus.map((e) => readCount(e, ordered)) : ["No fault history found for this ecu/code in the seed file or the stored car sessions."]));
  if (q.includeInfoMemory) {
    const info = memory(query, code, { list: "IS_LESEN", detail: "IS_LESEN_DETAIL" }, [], ordered, offsets);
    out.push("", "info memory", ...(info.length ? info : ["  none found"]));
  }
  return out.join("\n");
}
