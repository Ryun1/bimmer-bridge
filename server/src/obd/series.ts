import { BridgeError, cleanText } from "../errors.js";
import { pidByKey } from "./pids.js";
import type { GapLine, SampleLine, SessionLine } from "./sessionFile.js";
import { bucketSeconds, gapLengthMs, isGap, isSample, moduleOf, off, oneModulePerPid, pidInfo, sessionLabel, sessionWindow, type PidInfo, type Session } from "./summary.js";

/**
 * A few PIDs of an OBD log as a table to chart (obd_log_read with `pids`;
 * docs/history/specs/2026-12-21-obd-csv-series-design.md): CSV with an ISO time column and the
 * mean per bucket. A gap always leaves a row with no values, so no line is drawn across it.
 */

export const MAX_SERIES_PIDS = 6;
const SERIES_ROWS = 60;
const CHART_ROWS = 120;
const MAX_GAPS_LISTED = 12;

export interface SeriesOptions {
  /** 1-6 PID keys or hex; `volts` is the port voltage (ATRV). */
  pids: string[];
  from?: string;
  to?: string;
  bucketSec?: number;
}

/** The log's name for a PID the caller asked for by key or hex. */
function logPid(asked: string): string {
  if (/^(volts|atrv)$/i.test(asked)) return "ATRV";
  const def = pidByKey(asked);
  if (def === undefined) throw new BridgeError("invalid_arguments", `Unknown OBD PID "${cleanText(asked, 20)}": use a key as obd_log_read's table gives it (rpm, coolant, volts, …) or its hex.`);
  return def.pid.toString(16).toUpperCase().padStart(2, "0");
}

/** Four significant figures, as a number prints. */
const sig = (v: number) => String(Number(v.toPrecision(4)));
/** Bit-coded or coded values: a mean of two codes is no code, so the last reading is given. */
const CODED = new Set(["03", "13", "1C"]);
/** No reading for longer than this breaks the line as a gap does: the car stopped answering. */
const SILENT_MS = 30_000;

const usable = (l: SampleLine) => typeof l.pid === "string" && Number.isFinite(l.v) && Number.isFinite(l.m) && Number.isFinite(Date.parse(l.t));
const isoTime = (ms: number) => (Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : "");

/** The readings of one bucket within one part of the log. */
interface Row {
  part: number;
  bucket: number;
  /** The first and last reading's monotonic ms. */
  first: number;
  last: number;
  cells: Map<string, { sum: number; n: number; last: number }>;
}

/**
 * The readings in buckets, in file order. A gap line, or a silence of over SILENT_MS, starts a new
 * part of the log and a bucket never spans two, so no value mixes the two sides of a gap: the
 * monotonic clock alone cannot tell them apart, as it may stand still while the Mac sleeps.
 */
function rowsOf(s: Session, readings: ReadonlySet<SessionLine>, bMs: number): { rows: Row[]; skews: number[] } {
  const rows: Row[] = [];
  /** Per part: the wall clock less the monotonic one. One value each, never going back, so a clock set during a log does not reorder rows. */
  const skews: number[] = [];
  let gapSince = true;
  for (const l of s.lines) {
    if (isGap(l)) gapSince = true;
    if (!isSample(l) || !readings.has(l)) continue;
    let row = rows[rows.length - 1];
    if (gapSince || row === undefined || l.m - row.last > SILENT_MS) skews.push(Math.max(Date.parse(l.t) - l.m, ...skews.slice(-1)));
    gapSince = false;
    const part = skews.length - 1;
    const bucket = Math.floor(l.m / bMs);
    if (row === undefined || row.part !== part || row.bucket !== bucket) {
      row = { part, bucket, first: l.m, last: l.m, cells: new Map() };
      rows.push(row);
    }
    row.last = Math.max(row.last, l.m);
    const c = row.cells.get(l.pid) ?? { sum: 0, n: 0, last: 0 };
    row.cells.set(l.pid, { sum: c.sum + l.v, n: c.n + 1, last: l.v });
  }
  return { rows, skews };
}

/** One row of a series: the wall clock and the monotonic ms, and a value per PID; `gap`: a break, with no values. */
export interface SeriesPoint {
  t: number;
  m: number;
  gap: boolean;
  values: (number | null)[];
}

/** The rows as points, with a break between two parts of the log. */
function pointsOf(rows: Row[], skews: number[], shown: string[], bMs: number): SeriesPoint[] {
  const out: SeriesPoint[] = [];
  const add = (m: number, part: number, gap: boolean, values: (number | null)[]) => out.push({ t: m + (skews[part] ?? 0), m, gap, values });
  rows.forEach((r, i) => {
    const prev = rows[i - 1];
    const starts = prev === undefined || prev.part !== r.part;
    if (prev !== undefined && starts) add(prev.last + 1, prev.part, true, shown.map(() => null));
    // A part can start inside a bucket, whose own start then lies in or before the gap.
    add(starts ? r.first : r.bucket * bMs, r.part, false, shown.map((p) => {
      const c = r.cells.get(p);
      return c === undefined ? null : CODED.has(p) ? c.last : c.sum / c.n;
    }));
  });
  return out;
}

/**
 * The whole log as points to draw: the PIDs of `prefer` (as the log names them) it holds, else its
 * first ones, at most `max`. One module's readings per PID, named in the column when it is not the engine.
 */
export function chartSeries(s: Session, prefer: string[], max: number): { columns: PidInfo[]; points: SeriesPoint[] } {
  const readings = s.lines.filter(isSample).filter(usable);
  const held = new Set(readings.map((l) => l.pid));
  const wanted = prefer.filter((p) => held.has(p));
  const others = [...held].filter((p) => !CODED.has(p) && pidInfo(p).key !== "?").sort((a, b) => pidInfo(a).order - pidInfo(b).order);
  const shown = (wanted.length > 0 ? wanted : others).slice(0, max);
  if (shown.length === 0) return { columns: [], points: [] };
  let firstM = Infinity;
  let lastM = -Infinity;
  for (const l of readings) {
    firstM = Math.min(firstM, l.m);
    lastM = Math.max(lastM, l.m);
  }
  const { kept } = oneModulePerPid(readings.filter((l) => shown.includes(l.pid)));
  const modules = new Map(kept.map((l) => [l.pid, moduleOf(l)]));
  const bMs = bucketSeconds((lastM - firstM) / 1000, CHART_ROWS).sec * 1000;
  const { rows, skews } = rowsOf(s, new Set(kept), bMs);
  const columns = shown.map((p) => {
    const info = pidInfo(p);
    const module = modules.get(p) ?? null;
    return module === null ? info : { ...info, name: `${info.name} (module ${module}, not the engine)` };
  });
  return { columns, points: pointsOf(rows, skews, shown, bMs) };
}

export function seriesText(s: Session, o: SeriesOptions): string {
  const pids = [...new Set(o.pids.map(logPid))];
  const { fromM, toM } = sessionWindow(s, o);
  let firstM = Infinity;
  let lastM = -Infinity;
  const held = new Set<string>();
  const inWindow = s.lines.filter(isSample).filter((l) => usable(l) && l.m >= fromM && l.m <= toM);
  for (const l of inWindow) held.add(l.pid);
  const { kept, notes } = oneModulePerPid(inWindow.filter((l) => pids.includes(l.pid)));
  for (const l of kept) {
    firstM = Math.min(firstM, l.m);
    lastM = Math.max(lastM, l.m);
  }
  const shown = pids.filter((p) => held.has(p));
  const absent = pids.filter((p) => !held.has(p)).map((p) => pidInfo(p).key);
  const head = `OBD log "${sessionLabel(s)}", window ${off(fromM)}–${off(toM)}.`;
  if (shown.length === 0) {
    const names = [...held].map(pidInfo).sort((a, b) => a.order - b.order).map((i) => (i.key === "?" ? cleanText(i.pid, 10) : i.key));
    return `${head}\nNo reading of ${absent.join(", ")} in this window. ${names.length === 0 ? "The window holds no readings." : `It holds: ${names.join(", ")}.`}`;
  }

  const { sec, note } = bucketSeconds((lastM - firstM) / 1000, SERIES_ROWS, o.bucketSec);
  const bMs = sec * 1000;
  const { rows, skews } = rowsOf(s, new Set(kept), bMs);
  const csv = [["time", "offset_s", ...shown.map((p) => pidInfo(p).key)].join(",")];
  for (const p of pointsOf(rows, skews, shown, bMs)) {
    const cells = p.values.map((v, i) => (v === null ? "" : CODED.has(shown[i]!) ? String(v) : sig(v)));
    csv.push([isoTime(p.t), String(Math.round(p.m) / 1000), ...cells].join(","));
  }

  const gaps = s.lines.filter(isGap).filter((g) => g.m1 >= fromM && g.m0 <= toM);
  const columns = shown.map((p) => {
    const i = pidInfo(p);
    return `${i.key} = ${i.name}${i.unit === "" ? "" : `, ${i.unit}`}${CODED.has(p) ? " (a code: the last reading, not the mean)" : ""}`;
  });
  const out = [
    head,
    `Mean per ${sec} s${note}; time is the bucket's start (UTC; first and after a gap, the first reading), offset_s the seconds from the log's start. An empty cell: no reading. A row with no values: a gap, or over ${SILENT_MS / 1000} s with no reading; never join a line across it.`,
    `Columns: ${columns.join("; ")}.`,
  ];
  if (notes.length > 0) out.push(`Modules: ${notes.join("; ")}.`);
  if (absent.length > 0) out.push(`Left out, no reading in this window: ${absent.join(", ")}.`);
  if (gaps.length > 0) out.push(`Gaps: ${gaps.slice(0, MAX_GAPS_LISTED).map(gapText).join("; ")}${gaps.length > MAX_GAPS_LISTED ? `; … ${gaps.length - MAX_GAPS_LISTED} more` : ""}.`);
  if (!s.ended) out.push("The log has no end line: it is still running, or it was cut off.");
  return [...out, "", ...csv].join("\n");
}

function gapText(g: GapLine): string {
  return `${cleanText(String(g.from), 30)}, ${Math.round(gapLengthMs(g) / 1000)} s, ${cleanText(String(g.reason), 80)}`;
}
