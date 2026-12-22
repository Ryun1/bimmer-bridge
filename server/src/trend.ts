import { readFileSync } from "node:fs";
import type { JobResult } from "./apiTypes.js";
import type { CarEvent } from "./carLog.js";
import { notesCell } from "./carLogViews.js";
import { chargeBetween } from "./chargeAccounting.js";
import { completedCycleValues, cycleCode, cycleText, cycleTotals, newCycles } from "./formatBattery.js";
import { group, localTime, miles, storedTime, valueText, type ResultSet } from "./formatCommon.js";
import { faultCodeOf, findKey, isFaultSet } from "./formatEdiabas.js";
import { BLOCK3_CAPACITY, moduleGroup, parseBlock, rowKey, wrapLines } from "./formatHistory.js";
import { isNoStamp, type OdometerOffsets } from "./mileage.js";
import { entries, type MergedSnapshot } from "./sessionDiff.js";
import { saveReport } from "./sessionReport.js";
import type { SessionSnapshot, SnapshotRead } from "./snapshotStore.js";

/**
 * ediabas_trend: chosen values across the stored reads (sessions merged as ediabas_changes merges
 * them), oldest first, with the owner's hand-kept rows (trend-seed.json) marked `hand`. Reads only
 * the Mac's own files; nothing is sent to the car. Every value comes from a stored read or the seed
 * file, except `Off-drain mA (calc)`, calculated by the bridge from the DME's counters
 * (chargeAccounting.ts); a value that was not read prints `–`, never 0.
 */

/** A fault or info code watched in its own column (config.local.json `trend.codes`). */
export type TrendCode = { ecu: string; code: string; info?: boolean; label: string };

/** The seed file's name in the data directory. */
export const TREND_SEED_FILE = "trend-seed.json";
/** At most this many seed rows are used; a longer file is an error. */
export const TREND_SEED_MAX = 500;

/** One hand-kept row. `dashMi` in miles, `soc` in %, volts for the voltages. */
export interface TrendSeedRow {
  /** `YYYY-MM-DD`. */
  date: string;
  dashMi?: number;
  soc?: number;
  restingV?: number;
  ibsV?: number;
  note?: string;
  /** Where the figures come from, e.g. "owner's notes". */
  source: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function realDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const NUMBERS = ["dashMi", "soc", "restingV", "ibsV"] as const;

/** The reason row `e` is not valid, or undefined. */
function rowProblem(e: unknown): string | undefined {
  if (!isObject(e)) return "not an object";
  if (typeof e.date !== "string" || !realDate(e.date)) return "date missing or not a calendar date YYYY-MM-DD";
  if (typeof e.source !== "string" || !e.source.trim() || e.source.length > 80) return "source missing or not text of 1 to 80 characters";
  for (const k of NUMBERS) if (e[k] !== undefined && (typeof e[k] !== "number" || !Number.isFinite(e[k]))) return `${k} not a finite number`;
  if (e.note !== undefined && (typeof e.note !== "string" || e.note.length > 200)) return "note not text of 200 characters or fewer";
  return undefined;
}

/** The seed file (a JSON list of rows): its rows, `{ error }` when it cannot be used, null when there is no file. */
export function readTrendSeed(path: string): { rows: TrendSeedRow[] } | { error: string } | null {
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
  if (!Array.isArray(data)) return { error: "not a list of rows" };
  if (data.length > TREND_SEED_MAX) return { error: `more than ${TREND_SEED_MAX} rows` };
  for (const [i, e] of data.entries()) {
    const problem = rowProblem(e);
    if (problem) return { error: `row ${i}: ${problem}` };
  }
  return {
    rows: (data as TrendSeedRow[]).map((e) => {
      const row: TrendSeedRow = { date: e.date, source: e.source.trim() };
      for (const k of NUMBERS) if (e[k] !== undefined) row[k] = e[k];
      if (e.note !== undefined && e.note.trim()) row.note = e.note.trim();
      return row;
    }),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const NOT_READ = "–";
const DME = "N62_TUE";
const KGM = "KGM_60";
const PM_INFO_1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
const PM_INFO_2 = "STATUS_SYSTEMCHECK_PM_INFO_2";
const IBS = "STATUS_IBS_MESSWERTE";
const DASH = "STATUS_GWSZ_ANZEIGE";
const BLOCK_3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";

/** The read of `job` (no args) from `sgbd`, by the requested name or the variant that answered. */
function findRead(s: SessionSnapshot, sgbd: string, job: string): SnapshotRead | undefined {
  return Object.values(s.reads).find((r) => r.args === "" && r.job.toUpperCase() === job && [r.ecu, r.variant].some((n) => n?.toUpperCase() === sgbd));
}

/** The first finite number under `key` (any case) and its `_EINH` unit. */
function numberField(sets: ResultSet[], key: string): { value: number; unit: string } | undefined {
  for (const set of sets) {
    const k = findKey(set, key);
    const v = k === undefined ? undefined : set[k];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const u = findKey(set, key.replace(/_WERT$/, "_EINH"));
    return { value: v, unit: u !== undefined && typeof set[u] === "string" ? valueText(set[u], 10).trim() : "" };
  }
  return undefined;
}

/** A number without float noise (3 decimals at most). */
const num = (n: number): string => String(Math.round(n * 1000) / 1000);
const withUnit = (n: number, unit: string): string => (unit ? `${num(n)} ${unit}` : num(n));

/** `<value> <unit>` of `field` in the session's read of `sgbd job`, or `–`. */
function valueCell(s: SessionSnapshot, sgbd: string, job: string, field: string): string {
  const r = findRead(s, sgbd, job);
  const f = r ? numberField(r.sets, field) : undefined;
  return f ? withUnit(f.value, f.unit) : NOT_READ;
}

/** The dash's reading in miles (KOMB60 gives km), `no stamp` for an all-ones value, or `–`. */
function dashCell(s: SessionSnapshot): string {
  const r = findRead(s, "KOMB60", DASH);
  const f = r ? numberField(r.sets, "STAT_GWSZ_ANZEIGE_WERT") : undefined;
  if (!f) return NOT_READ;
  if (isNoStamp(f.value)) return "no stamp";
  return miles(f.value).replace(/ mi$/, "");
}

/** The newest 3 completed-cycle codes; `seen` collects each code's stored text. */
function sleepCell(s: SessionSnapshot, seen: Map<string, string>): string {
  const r = findRead(s, DME, PM_INFO_1);
  if (!r) return NOT_READ;
  const values = completedCycleValues(r.sets).slice(0, 3).map(cycleCode);
  for (const v of values) if (v.text !== undefined && !seen.has(v.code)) seen.set(v.code, v.text);
  return values.length ? values.map((v) => v.code).join(" / ") : "no values";
}

/**
 * The completed sleep cycles new since the earlier read `a` (earlierPm1): the count, then the codes
 * other than 0 (no violation, no standing consumer) with their counts; `?` when either read is missing.
 */
function newCyclesCell(cur: SessionSnapshot, a: SnapshotRead | undefined): string {
  const b = findRead(cur, DME, PM_INFO_1);
  if (!a || !b) return "?";
  const before = completedCycleValues(a.sets);
  const now = completedCycleValues(b.sets);
  if (!before.length || !now.length || before.length !== now.length) return "not compared";
  const n = newCycles(before, now);
  if ("text" in n) return n.text;
  if (!n.fresh.length) return "0";
  // By the leading code, as the Sleep column reads a stored value ("0 keine Ruhestromverletzung, …" is code 0).
  const quiet = cycleText(0);
  // A value the table cannot decode prints as given (cycleText), cut to 20 characters for the cell.
  const loud = n.fresh.map((v) => (cycleText(v) === valueText(v) ? valueText(v, 20) : cycleText(v))).filter((t) => t !== quiet);
  const counted = cycleTotals(loud.map((t) => t.replace(/, no standing consumer$/, ""))).map(([t, c]) => `${c}× ${t}`);
  return counted.length ? `${n.fresh.length}: ${counted.join(", ")}` : String(n.fresh.length);
}

/** The calculated engine-off average since the earlier read `a` (earlierPm1), whole mA; `?` without one, `–` when it cannot be calculated. */
function offDrainCell(cur: SessionSnapshot, a: SnapshotRead | undefined): string {
  if (!a) return "?";
  const b = findRead(cur, DME, PM_INFO_1);
  const off = a && b ? chargeBetween(a, b).off : undefined;
  return off ? String(off.mA) : NOT_READ;
}

const asJob = (r: SnapshotRead): JobResult => ({ ecu: r.ecu, job: r.job, jobStatus: "OKAY", variant: r.variant, systemResults: null, sets: r.sets });

/** Block 3 rows of `cur` not in `prev`, by module; `?` when either read is missing. */
function wakeCell(cur: SessionSnapshot, prev: SessionSnapshot | undefined): string {
  const b = findRead(cur, KGM, BLOCK_3);
  const a = prev ? findRead(prev, KGM, BLOCK_3) : undefined;
  if (!a || !b) return "?";
  const before = parseBlock(asJob(a)).records;
  const now = parseBlock(asJob(b)).records;
  const keys = new Set(before.map(rowKey));
  const fresh = now.filter((r) => !keys.has(rowKey(r)));
  if (!fresh.length) return "0";
  const byModule = new Map<string, number>();
  for (const r of fresh) byModule.set(moduleGroup(r), (byModule.get(moduleGroup(r)) ?? 0) + 1);
  const counted = [...byModule.entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(", ");
  const wrapped = wrapLines(before, now, BLOCK3_CAPACITY).length ? " (buffer wrapped)" : "";
  return `${fresh.length}: ${counted}${wrapped}`;
}

/** The newest read of `job` with `args` sent to `ecu` or answered by it (the variant). */
function moduleRead(s: SessionSnapshot, ecu: string, job: string, args: string): SnapshotRead | undefined {
  let found: SnapshotRead | undefined;
  for (const r of Object.values(s.reads)) {
    if (r.job.toUpperCase() !== job || r.args !== args || ![r.ecu, r.variant].some((n) => n?.toUpperCase() === ecu)) continue;
    if (!found || Date.parse(r.at) > Date.parse(found.at)) found = r;
  }
  return found;
}

/**
 * `present` (present now, stored or not), `stored` (not present now, stored), else the module's
 * own phrase (faultStatus.ts), short; `in memory (no state)` when the set has none.
 */
function stateOf(p: string | undefined): string {
  if (p === undefined) return "in memory (no state)";
  if (/^present now\b/.test(p)) return "present";
  if (/^not present now, (stored|OBD-debounced)$/.test(p)) return "stored";
  return clean(valueText(p, 40));
}

/** `present` / `stored` / `absent` / `not read`; an info code adds its detail read's frequency. */
function codeCell(s: SessionSnapshot, c: TrendCode): string {
  const list = moduleRead(s, c.ecu, c.info ? "IS_LESEN" : "FS_LESEN", "");
  if (!list) return "not read";
  const code = parseInt(c.code, 16);
  const e = entries(list).find((x) => x.code === code);
  if (!e) return "absent";
  const state = stateOf(e.presence);
  if (!c.info) return state;
  const detail = moduleRead(s, c.ecu, "IS_LESEN_DETAIL", String(code));
  const set = detail?.sets.find((x) => isFaultSet(x) && faultCodeOf(x) === code);
  const k = set ? findKey(set, "F_HFK") : undefined;
  if (!set || k === undefined) return state;
  const f = set[k];
  return `${state}, frequency ${f === -1 ? "not counted" : valueText(f, 20)}`;
}

/** Local `HH:MM–HH:MM` of the first and last stored read (the date too when the last is on another day). */
function carOn(s: SessionSnapshot): string {
  const times = Object.values(s.reads).map((r) => Date.parse(r.at)).filter((t) => Number.isFinite(t));
  if (!times.length) return NOT_READ;
  const a = localTime(new Date(Math.min(...times)));
  const b = localTime(new Date(Math.max(...times)));
  return `${a.slice(11, 16)}–${a.slice(0, 10) === b.slice(0, 10) ? b.slice(11, 16) : b.slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

/** A table cell: no pipe or line break. */
const clean = (t: string): string => t.replace(/[\r\n]+/g, " ").replace(/\|/g, "/");

export interface TrendRow {
  /** Sorts the rows: `YYYY-MM-DD` then the local time for bridge rows. */
  key: string;
  hand: boolean;
  cells: string[];
}

export interface TrendOptions {
  /** The stored read before the first of `reads`, for its wake-up rows; undefined when none. */
  before?: MergedSnapshot | undefined;
  /** Stored reads older than those shown; seed rows older than the first shown read are left out then. */
  olderReads?: number;
  /** The seed file's path, for its error line. */
  seedPath?: string;
  /** The newest read of a key (as `reads` is keyed) from the stored sessions older than `before` (else the first row), newest first. */
  earlier?: ((key: string) => SnapshotRead | undefined) | undefined;
  /** The car log's live events, for the Notes cell; none: the cell stays empty. */
  carLog?: CarEvent[];
}

/** The latest read's time of a stored read (ms), else its start. */
function readEnd(s: SessionSnapshot): number {
  const times = Object.values(s.reads).map((r) => Date.parse(r.at)).filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : Date.parse(s.start);
}

/** The trend's columns and rows as data: `cells` in the order of `head`. */
export interface TrendRows {
  head: string[];
  rows: TrendRow[];
  /** How many of the rows are hand-kept. */
  hand: number;
  /** Each sleep code seen, with its stored text. */
  sleepCodes: Map<string, string>;
}

/**
 * The trend table, markdown: one row per read in `reads` (oldest first) and per seed row, oldest
 * first (a seed row before a bridge row on the same date), then one source line per column.
 */
export function trendTable(reads: MergedSnapshot[], seed: ReturnType<typeof readTrendSeed>, codes: TrendCode[], _offsets: OdometerOffsets, opts: TrendOptions = {}): string {
  const { head, rows, hand: handCount, sleepCodes } = trendRows(reads, seed, codes, opts);
  const out: string[] = [];
  const older = opts.olderReads ? ` (${opts.olderReads} older not shown)` : "";
  out.push(`Trend: ${reads.length} stored read${reads.length === 1 ? "" : "s"}${older} and ${handCount} hand-kept row${handCount === 1 ? "" : "s"}, oldest first. – = not read.`);
  if (seed && "error" in seed) out.push(`${opts.seedPath ?? TREND_SEED_FILE} is not used: ${seed.error}. The bridge rows are shown.`);
  out.push("");
  out.push(`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`);
  for (const r of rows) out.push(`| ${r.cells.map(clean).join(" | ")} |`);
  out.push("");
  if (sleepCodes.size) {
    const codes = [...sleepCodes.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
    out.push(`Sleep codes: ${codes.map(([k, t]) => `${k} = ${t}`).join("; ")} (the module's own text, as stored).`, "");
  }
  out.push("Sources:");
  out.push(
    "- Date: the car session's start (local); hand rows: the seed's date",
    `- Source: bridge = a stored car session (its start in UTC; sessions less than 6 h apart are one read, as in ediabas_changes); hand = ${TREND_SEED_FILE}, with its source`,
    "- Car-on: the first and last stored car read of the read (local)",
    "- Dash mi: KOMB60 STATUS_GWSZ_ANZEIGE STAT_GWSZ_ANZEIGE_WERT, km shown as miles; hand rows: dashMi",
    `- Q SOC (Ah): ${DME} ${PM_INFO_2} STAT_Q_SOC_AKTUELL_WERT, with the unit the module gives (Ah); bridge rows only`,
    `- SOC % (hand): hand rows only (the seed's soc, %); never a module value`,
    `- SOC fit: ${DME} ${PM_INFO_2} STAT_SOC_FIT_WERT`,
    `- Sleep (newest 3): ${DME} ${PM_INFO_1} STAT_RUHESTROM codes of the newest 3 completed cycles (VOR_1 … VOR_3), newest first`,
    `- New cycles: ${DME} ${PM_INFO_1} completed sleep cycles new since the newest earlier bridge row that holds the read (counted as ediabas_changes counts them), then the codes other than 0 (no violation, no standing consumer) with their counts; ? when either read is missing; otherwise why the count cannot be told, as ediabas_changes prints it; hand rows –`,
    `- Off-drain mA (calc): calculated by the bridge from ${DME} ${PM_INFO_1}'s charge counters against the newest earlier bridge row that holds the read: (the rise in STAT_BATTERIEENTLADUNG_GESAMT_WERT − the rise in STAT_BATTENTLADUNG_GESAMT_BEI_MOTOR_LAEUFT_WERT) ÷ the hours between the reads, whole mA (the hours include any time the engine ran); – when it cannot be calculated (a read or counter missing, a counter lower than before, reads less than 6 h apart: ediabas_changes says why); ? with no earlier row holding the read; hand rows –`,
    `- IBS V: ${DME} ${IBS} STAT_UBATT_IBS_WERT; hand rows: ibsV`,
    "- Resting V: hand rows only (restingV)",
    `- Wake rows new: ${KGM} ${BLOCK_3} rows not in the previous bridge row's read, by module; ? when either read is missing`,
    ...codes.map((c) => `- ${clean(c.label)}: ${c.ecu} ${c.info ? "IS_LESEN" : "FS_LESEN"} code ${c.code}: present / stored / absent / not read${c.info ? "; the frequency from IS_LESEN_DETAIL when it was read" : ""}`),
    "- Notes: bridge rows: the car log's events since the previous bridge row (car-log.json, without ids, cut at 200 characters); hand rows: the seed's note",
  );
  return out.join("\n") + "\n";
}

/** The rows of trendTable, oldest first. */
export function trendRows(reads: MergedSnapshot[], seed: ReturnType<typeof readTrendSeed>, codes: TrendCode[], opts: TrendOptions = {}): TrendRows {
  const head = ["Date", "Source", "Car-on", "Dash mi", "Q SOC (Ah)", "SOC % (hand)", "SOC fit", "Sleep (newest 3)", "New cycles", "Off-drain mA (calc)", "IBS V", "Resting V", "Wake rows new", ...codes.map((c) => clean(c.label)), "Notes"];
  const rows: TrendRow[] = [];
  const sleepCodes = new Map<string, string>();
  /** PM_INFO_1 of the newest bridge row before row i that holds it, then `before`, then the earlier reads. */
  const earlierPm1 = (i: number): SnapshotRead | undefined => {
    for (let j = i - 1; j >= 0; j--) {
      const r = findRead(reads[j]!, DME, PM_INFO_1);
      if (r) return r;
    }
    const r = opts.before ? findRead(opts.before, DME, PM_INFO_1) : undefined;
    if (r) return r;
    try {
      return opts.earlier?.(`${DME}:${PM_INFO_1}`);
    } catch {
      return undefined; // A store error leaves the cell as without it.
    }
  };
  reads.forEach((s, i) => {
    const when = storedTime(s.start).slice(0, 16);
    const prevRow = i === 0 ? opts.before : reads[i - 1];
    const notes = opts.carLog?.length && prevRow ? notesCell(opts.carLog, readEnd(prevRow), readEnd(s)) : "";
    rows.push({
      key: when,
      hand: false,
      cells: [
        when,
        `bridge ${s.start}`,
        carOn(s),
        dashCell(s),
        valueCell(s, DME, PM_INFO_2, "STAT_Q_SOC_AKTUELL_WERT"),
        "",
        valueCell(s, DME, PM_INFO_2, "STAT_SOC_FIT_WERT"),
        sleepCell(s, sleepCodes),
        newCyclesCell(s, earlierPm1(i)),
        offDrainCell(s, earlierPm1(i)),
        valueCell(s, DME, IBS, "STAT_UBATT_IBS_WERT"),
        "",
        wakeCell(s, i === 0 ? opts.before : reads[i - 1]),
        ...codes.map((c) => codeCell(s, c)),
        notes,
      ],
    });
  });
  const firstDay = reads.length ? storedTime(reads[0]!.start).slice(0, 10) : "";
  const seedRows = seed && "rows" in seed ? seed.rows.filter((r) => !opts.olderReads || r.date >= firstDay) : [];
  for (const r of seedRows) {
    const opt = (v: number | undefined, unit: string) => (v === undefined ? NOT_READ : withUnit(v, unit));
    rows.push({
      key: r.date,
      hand: true,
      cells: [
        r.date,
        `hand: ${r.source}`,
        NOT_READ,
        r.dashMi === undefined ? NOT_READ : group(r.dashMi),
        NOT_READ,
        opt(r.soc, "%"),
        NOT_READ,
        NOT_READ,
        NOT_READ,
        NOT_READ,
        opt(r.ibsV, "V"),
        opt(r.restingV, "V"),
        NOT_READ,
        ...codes.map(() => NOT_READ),
        r.note ?? "",
      ],
    });
  }
  // Stable: a hand row sorts before a bridge row of the same date.
  rows.sort((a, b) => (a.key.slice(0, 10) !== b.key.slice(0, 10) ? (a.key < b.key ? -1 : 1) : a.hand !== b.hand ? Number(b.hand) - Number(a.hand) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return { head, rows, hand: seedRows.length, sleepCodes };
}

/** Writes the trend to `dir` as `bridge-trend-YYYY-MM-DD-HHmm.md` (local `at`), never overwriting. Returns the path. */
export function saveTrend(dir: string, at: Date, text: string): string {
  return saveReport(dir, at, text, "bridge-trend");
}
