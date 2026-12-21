import { BridgeError, cleanText } from "../errors.js";
import { pidByKey } from "./pids.js";
import type { GapLine, SampleLine } from "./sessionFile.js";
import { bucketSeconds, gapLengthMs, isGap, isSample, off, pidInfo, sessionLabel, sessionWindow, type Session } from "./summary.js";

/**
 * A few PIDs of an OBD log as a table to chart (obd_log_read with `pids`;
 * docs/history/specs/2026-12-21-obd-csv-series-design.md): CSV with an ISO time column and the
 * mean per bucket. A gap always leaves a row with no values, so no line is drawn across it.
 */

export const MAX_SERIES_PIDS = 6;
const SERIES_ROWS = 60;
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

interface Row {
  /** Wall-clock ms; the row's place in the table is its monotonic `m`. */
  t: number;
  m: number;
  cells: string[];
}

export function seriesText(s: Session, o: SeriesOptions): string {
  const pids = [...new Set(o.pids.map(logPid))];
  const { fromM, toM, start } = sessionWindow(s, o);
  const inWindow = s.lines
    .filter(isSample)
    .filter((l) => typeof l.v === "number" && Number.isFinite(l.v) && typeof l.m === "number" && l.m >= fromM && l.m <= toM);
  const byPid = new Map<string, SampleLine[]>();
  for (const l of inWindow) (byPid.get(l.pid) ?? byPid.set(l.pid, []).get(l.pid)!).push(l);

  const shown = pids.filter((p) => byPid.has(p));
  const absent = pids.filter((p) => !byPid.has(p)).map((p) => pidInfo(p).key);
  const head = `OBD log "${sessionLabel(s)}", window ${off(fromM)}–${off(toM)}.`;
  if (shown.length === 0) {
    const held = [...byPid.keys()].map(pidInfo).sort((a, b) => a.order - b.order).map((i) => (i.key === "?" ? i.pid : i.key));
    return `${head}\nNo reading of ${absent.join(", ")} in this window. ${held.length === 0 ? "The window holds no readings." : `It holds: ${held.join(", ")}.`}`;
  }

  const used = shown.flatMap((p) => byPid.get(p) ?? []);
  let firstM = Infinity;
  let lastM = -Infinity;
  for (const l of used) {
    firstM = Math.min(firstM, l.m);
    lastM = Math.max(lastM, l.m);
  }
  const { sec, note } = bucketSeconds((lastM - firstM) / 1000, SERIES_ROWS, o.bucketSec);
  const bMs = sec * 1000;
  const k0 = Math.floor(firstM / bMs);
  const n = Math.floor(lastM / bMs) - k0 + 1;

  // Per bucket: each PID's sum and count, and the wall clock less the monotonic one at its first reading.
  const sums = Array.from({ length: n }, () => shown.map(() => ({ sum: 0, n: 0 })));
  const skew = Array.from<number | undefined>({ length: n });
  const firstIn = Array.from<number>({ length: n }).fill(Infinity);
  const col = new Map(shown.map((p, i) => [p, i]));
  for (const l of used) {
    const k = Math.floor(l.m / bMs) - k0;
    const cell = sums[k]?.[col.get(l.pid) ?? -1];
    if (cell === undefined) continue;
    cell.sum += l.v;
    cell.n++;
    firstIn[k] = Math.min(firstIn[k] ?? Infinity, l.m);
    const t = Date.parse(l.t);
    if (skew[k] === undefined && Number.isFinite(t)) skew[k] = t - l.m;
  }

  const gaps = s.lines.filter(isGap).filter((g) => g.m1 >= fromM && g.m0 <= toM);
  // Where a chart would join across a gap inside bucket k: before k's row (all of k was read after the gap), or after it.
  const breakBefore = new Set<number>();
  const breakAfter = new Map<number, GapLine>();
  for (const g of gaps) {
    const k = Math.floor(g.m0 / bMs) - k0;
    if (g.m0 <= (firstIn[k] ?? Infinity)) breakBefore.add(k);
    else if (!breakAfter.has(k)) breakAfter.set(k, g);
  }
  const empty = (k: number) => (sums[k] ?? []).every((c) => c.n === 0);
  const rows: Row[] = [];
  let lastSkew = Number.isFinite(start) ? start : 0;
  for (let k = 0; k < n; k++) {
    const m = (k0 + k) * bMs;
    lastSkew = skew[k] ?? lastSkew;
    const none = shown.map(() => "");
    if (breakBefore.has(k) && k > 0 && !empty(k) && !empty(k - 1)) rows.push({ t: m + lastSkew - 1, m: m - 1, cells: none });
    rows.push({ t: m + lastSkew, m, cells: (sums[k] ?? []).map((c) => (c.n === 0 ? "" : sig(c.sum / c.n))) });
    const g = breakAfter.get(k);
    if (g !== undefined && k + 1 < n && !empty(k + 1)) rows.push({ t: g.m0 + lastSkew, m: g.m0, cells: none });
  }

  const units = shown.map((p) => {
    const i = pidInfo(p);
    return `${i.key} = ${i.name}${i.unit === "" ? "" : `, ${i.unit}`}`;
  });
  const out = [head, `Mean per ${sec} s${note}; time is the bucket's start (UTC), offset_s the seconds from the log's start. An empty cell: no reading.`, `Columns: ${units.join("; ")}.`];
  if (absent.length > 0) out.push(`Left out, no reading in this window: ${absent.join(", ")}.`);
  if (gaps.length > 0) {
    out.push(`Gaps (never join a line across one): ${gaps.slice(0, MAX_GAPS_LISTED).map(gapText).join("; ")}${gaps.length > MAX_GAPS_LISTED ? `; … ${gaps.length - MAX_GAPS_LISTED} more` : ""}.`);
  }
  if (!s.ended) out.push("The log has no end line: it is still running, or it was cut off.");
  out.push("", ["time", "offset_s", ...shown.map((p) => pidInfo(p).key)].join(","));
  for (const r of rows) out.push([new Date(r.t).toISOString(), String(Math.round(r.m) / 1000), ...r.cells].join(","));
  return out.join("\n");
}

function gapText(g: GapLine): string {
  return `${cleanText(g.from, 30)}, ${Math.round(gapLengthMs(g) / 1000)} s, ${cleanText(g.reason, 80)}`;
}
