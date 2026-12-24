import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { BridgeError, cleanText } from "../errors.js";
import { localTime } from "../formatCommon.js";
import { fuelStatusText, isOpenLoop, mph, pidByKey, TRIM_KEYS } from "./pids.js";
import { SESSION_FORMAT, type EndLine, type ErrorLine, type GapLine, type HeaderLine, type SampleLine, type SessionLine } from "./sessionFile.js";

/**
 * Reads OBD session files and summarises them as compact text for Claude (spike §4,
 * docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md): a header line, a per-PID table,
 * events in time order (threshold runs with their peak, steps, gaps, the end or its absence) and
 * min/mean/max per time bucket. Times in events and buckets are offsets from the start (`+07:01`,
 * the file's monotonic `m`), so a Mac that slept or an NTP step does not reorder them.
 */

export interface Thresholds {
  /** Coolant above this is an event (default 110 °C). */
  coolantHighC: number;
  /** Short-term fuel trim beyond ± this (default 15 %). */
  stftAbsPct: number;
  /** Long-term fuel trim beyond ± this (default 10 %). */
  ltftAbsPct: number;
  /** Port voltage (ATRV) below this; pass `battery.warnBelowVolts` from the config (default 12.2 V). */
  voltsLow: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { coolantHighC: 110, stftAbsPct: 15, ltftAbsPct: 10, voltsLow: 12.2 };

export interface Session {
  header: HeaderLine;
  /** Every complete line after the header, in file order. */
  lines: SessionLine[];
  /** The last line was cut off (the logger was killed mid-write). */
  torn: boolean;
  /** The file has an `end` line. */
  ended: boolean;
}

export interface SummaryOptions {
  /** Window start: an offset from the session start (`+06:30`, `1:02:00`) or an ISO time. */
  from?: string;
  /** Window end, as `from`. */
  to?: string;
  /** Bucket width in seconds; by default about 20 buckets, wider if the text would pass 6 000 characters. */
  bucketSec?: number;
  thresholds?: Partial<Thresholds>;
}

export interface SessionListing {
  /** The file name without `.jsonl` (the session id). */
  name: string;
  label: string;
  started: string;
  lengthSec: number;
  preset: string;
  bytes: number;
  ended: boolean;
}

const SUMMARY_TARGET_CHARS = 6000;
const TARGET_BUCKETS = 20;
const MAX_BUCKETS = 240;
const MAX_EVENTS = 30;
/** More events than this of one kind for one PID become a single line (a noisy or oscillating signal). */
const PER_PID_EVENTS = 6;
const NICE_BUCKETS_SEC = [5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 900, 1200, 1800, 3600, 7200, 14_400, 28_800, 86_400];
/** A step: the median of 3 samples moved more than this within STEP_WINDOW_MS (only slow-moving PIDs). */
const STEP_DELTA: Record<string, number> = { "05": 8, "07": 3, "09": 3, "0F": 8, "2F": 10, "33": 5, "42": 1, "46": 8, ATRV: 1 };
const STEP_WINDOW_MS = 10_000;
/** How much of a file's start and end `listSessions` reads. */
const PEEK_BYTES = 64 * 1024;

export const isSample = (l: SessionLine): l is SampleLine => !("type" in l);
export const isGap = (l: SessionLine): l is GapLine => "type" in l && l.type === "gap";
export const isError = (l: SessionLine): l is ErrorLine => "type" in l && l.type === "error";
export const isEnd = (l: SessionLine): l is EndLine => "type" in l && l.type === "end";

/** The module a reading came from when it was not the engine (`18`); null: the engine's, or an older file that does not say. */
export const moduleOf = (l: SampleLine): string | null => (typeof l.src === "string" && l.src !== "" ? cleanText(l.src, 8) : null);

/**
 * One module's readings per PID, so no mean, join or table mixes two modules' values of it: the
 * engine's when it has any, else those of the module that answered first. `notes` says, per PID,
 * whose readings are kept when not the engine's and how many of another module were left out.
 */
export function oneModulePerPid(samples: SampleLine[]): { kept: SampleLine[]; notes: string[] } {
  const byPid = new Map<string, Map<string | null, number>>();
  for (const l of samples) {
    const counts = byPid.get(l.pid) ?? new Map<string | null, number>();
    counts.set(moduleOf(l), (counts.get(moduleOf(l)) ?? 0) + 1);
    byPid.set(l.pid, counts);
  }
  const chosen = new Map<string, string | null>();
  const notes: string[] = [];
  for (const [pid, counts] of byPid) {
    const pick = counts.has(null) ? null : ([...counts.keys()][0] ?? null);
    chosen.set(pid, pick);
    const said = pick === null ? [] : [`module ${pick}'s`];
    for (const [m, n] of counts) if (m !== pick) said.push(`${n} reading${n === 1 ? "" : "s"} of module ${m} left out`);
    if (said.length === 0) continue;
    const key = pidInfo(pid).key;
    notes.push(`${key === "?" ? cleanText(pid, 10) : key}: ${said.join(", ")}`);
  }
  return { kept: samples.filter((l) => moduleOf(l) === chosen.get(l.pid)), notes };
}

function parseLine(text: string): SessionLine | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as SessionLine) : null;
  } catch {
    return null;
  }
}

function asHeader(l: SessionLine | null): HeaderLine | null {
  return l !== null && "type" in l && l.type === "header" && (l as HeaderLine).format === SESSION_FORMAT ? (l as HeaderLine) : null;
}

/** Reads a session file. Only the last line can be torn; a torn last line is dropped and reported (`torn`). A line in the middle that does not parse is skipped. */
export function readSession(path: string): Session {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new BridgeError("invalid_arguments", `No OBD log "${cleanText(basename(path), 80)}".`);
    throw e;
  }
  const parts = text.split("\n");
  const tail = parts.pop() ?? "";
  const lines: SessionLine[] = [];
  for (const p of parts) {
    if (p === "") continue;
    const l = parseLine(p);
    if (l !== null) lines.push(l);
  }
  let torn = false;
  if (tail !== "") {
    const l = parseLine(tail);
    if (l === null) torn = true;
    else lines.push(l);
  }
  const header = asHeader(lines[0] ?? null);
  if (header === null) {
    throw new BridgeError("invalid_arguments", `"${cleanText(basename(path), 80)}" is not an OBD log (no ${SESSION_FORMAT} header).`);
  }
  const body = lines.slice(1);
  return { header, lines: body, torn, ended: body.some(isEnd) };
}

/** The line's position in monotonic ms since the start (a gap: where it starts). */
function mOf(l: SessionLine): number {
  if (isGap(l)) return l.m0;
  return typeof (l as { m?: unknown }).m === "number" ? (l as { m: number }).m : 0;
}

/**
 * A gap's length for the reader: by the wall clock (`from` to `to`), since the monotonic clock may
 * stand still while the Mac sleeps (a "mac slept" gap is then ~0 ms on it) or run on, by platform
 * and Node version; the monotonic length when the wall-clock times are unreadable. The monotonic
 * positions still order the events.
 */
export function gapLengthMs(g: GapLine): number {
  const wall = Date.parse(g.to) - Date.parse(g.from);
  return Number.isFinite(wall) && wall >= 0 ? wall : Math.max(0, g.m1 - g.m0);
}

/** The last monotonic ms the file reaches. */
export function lastM(lines: SessionLine[]): number {
  let m = 0;
  for (const l of lines) m = Math.max(m, isGap(l) ? l.m1 : mOf(l));
  return m;
}

/** Wall-clock ms of the start: the header's `started`, else the first timed line's `t - m`. */
export function startWall(header: HeaderLine, lines: SessionLine[]): number {
  const s = typeof header.started === "string" ? Date.parse(header.started) : NaN;
  if (!Number.isNaN(s)) return s;
  for (const l of lines) {
    const t = (l as { t?: unknown }).t;
    if (typeof t === "string" && !Number.isNaN(Date.parse(t))) return Date.parse(t) - mOf(l);
  }
  return NaN;
}

/** `+07:01` (or `+1:02:03` past an hour). */
export function off(ms: number): string {
  return `+${clock(ms)}`;
}

/** `10:00` or `2:00:00`. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

/** Three significant figures or so: 2042, 58.8, 0.38, -2.34. */
function num(v: number): string {
  const a = Math.abs(v);
  const s = a >= 100 ? String(Math.round(v)) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
}

/** An offset (`+06:30`, `6:30`, `1:02:00`) or an ISO time, as monotonic ms since the start. */
function windowMs(name: "from" | "to", s: string, start: number): number {
  const o = /^\+?(\d+):(\d{2})(?::(\d{2}))?$/.exec(s.trim());
  if (o) {
    const [a, b, c] = [Number(o[1]), Number(o[2]), o[3] === undefined ? null : Number(o[3])];
    return (c === null ? a * 60 + b : a * 3600 + b * 60 + c) * 1000;
  }
  const t = /^\d{4}-\d{2}-\d{2}T/.test(s.trim()) ? Date.parse(s) : NaN;
  if (Number.isNaN(t) || Number.isNaN(start)) {
    throw new BridgeError("invalid_arguments", `"${name}" must be an offset from the start like +06:30 or an ISO time like 2026-12-05T09:06:30Z (got "${cleanText(s, 40)}").`);
  }
  return t - start;
}

export interface PidInfo {
  pid: string;
  key: string;
  unit: string;
  name: string;
  order: number;
}

export function pidInfo(pid: string): PidInfo {
  if (pid === "ATRV") return { pid, key: "volts", unit: "V", name: "voltage at the reader's port (ATRV)", order: 1000 };
  const def = pidByKey(pid);
  if (!def) return { pid, key: "?", unit: "", name: "unknown PID", order: 999 };
  return { pid, key: def.key, unit: def.unit, name: def.name, order: def.pid };
}

interface Series {
  info: PidInfo;
  samples: SampleLine[];
  min: number;
  max: number;
  mean: number;
}

interface Event {
  m: number;
  text: string;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function padLeft(s: string, n: number): string {
  return s.length >= n ? s : " ".repeat(n - s.length) + s;
}

/** RPM above this is the engine running. */
const ENGINE_RUNNING_RPM = 400;
/** How far from an ATRV sample the RPM sample that says whether the engine runs may be. */
const RPM_NEAR_MS = 15_000;

/** Whether the RPM sample nearest `m` (within RPM_NEAR_MS) shows the engine running; false with no RPM sample near. */
function engineRunningAt(rpm: SampleLine[], m: number): boolean {
  let lo = 0;
  let hi = rpm.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((rpm[mid]?.m ?? 0) < m) lo = mid + 1;
    else hi = mid;
  }
  let best: SampleLine | undefined;
  for (const c of [rpm[lo - 1], rpm[lo]]) {
    if (c !== undefined && Math.abs(c.m - m) <= RPM_NEAR_MS && (best === undefined || Math.abs(c.m - m) < Math.abs(best.m - m))) best = c;
  }
  return best !== undefined && best.v > ENGINE_RUNNING_RPM;
}

/**
 * Runs of samples beyond a threshold, one event each with its peak (one line for the PID when there are more than PER_PID_EVENTS).
 * Low port voltage counts only with the engine running (the nearest RPM sample within 15 s above 400 rpm): with it off, a
 * resting battery below the threshold is not a charging fault.
 */
function thresholdEvents(series: Series[], th: Thresholds): Event[] {
  const out: Event[] = [];
  const rpm = series.find((x) => x.info.pid === "0C")?.samples ?? [];
  for (const s of series) {
    const { pid, key, name } = s.info;
    let rule: { beyond: (v: number, m: number) => boolean; worse: (a: number, b: number) => boolean; what: string; peak: string } | null = null;
    if (pid === "05") rule = { beyond: (v) => v > th.coolantHighC, worse: (a, b) => a > b, what: `above ${th.coolantHighC} °C`, peak: "peak" };
    else if (pid === "06" || pid === "08") rule = { beyond: (v) => Math.abs(v) > th.stftAbsPct, worse: (a, b) => Math.abs(a) > Math.abs(b), what: `past ±${th.stftAbsPct} %`, peak: "peak" };
    else if (pid === "07" || pid === "09") rule = { beyond: (v) => Math.abs(v) > th.ltftAbsPct, worse: (a, b) => Math.abs(a) > Math.abs(b), what: `past ±${th.ltftAbsPct} %`, peak: "peak" };
    else if (pid === "ATRV") rule = {
        beyond: (v, m) => v < th.voltsLow && engineRunningAt(rpm, m),
        worse: (a, b) => a < b,
        what: `below ${th.voltsLow} V with the engine running`,
        peak: "lowest",
      };
    if (rule === null) continue;
    const r = rule;
    type Run = { first: SampleLine; last: SampleLine; peak: SampleLine };
    const runs: Run[] = [];
    let run: Run | null = null;
    const flush = () => {
      if (run !== null) runs.push(run);
      run = null;
    };
    for (const x of s.samples) {
      if (r.beyond(x.v, x.m)) {
        if (run === null) run = { first: x, last: x, peak: x };
        else {
          run.last = x;
          if (r.worse(x.v, run.peak.v)) run.peak = x;
        }
      } else flush();
    }
    flush();
    const first = runs[0];
    const lastRun = runs[runs.length - 1];
    if (first === undefined || lastRun === undefined) continue;
    if (runs.length > PER_PID_EVENTS) {
      const peak = runs.reduce((p, x) => (r.worse(x.peak.v, p.v) ? x.peak : p), first.peak);
      out.push({
        m: first.first.m,
        text: `${off(first.first.m)}–${off(lastRun.last.m)} ${key} (${name}) ${r.what} ${runs.length} times (${r.peak} ${num(peak.v)} at ${off(peak.m)})`,
      });
      continue;
    }
    for (const x of runs) {
      const span = x.first.m === x.last.m ? off(x.first.m) : `${off(x.first.m)}–${off(x.last.m)}`;
      out.push({ m: x.first.m, text: `${span} ${key} (${name}) ${r.what} (${r.peak} ${num(x.peak.v)} at ${off(x.peak.m)})` });
    }
  }
  return out;
}

const median3 = (a: number, b: number, c: number) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

/** Steps on slow PIDs: the median of 3 samples moved more than STEP_DELTA within 10 s (one bad read is not a step); one line for the PID when there are more than PER_PID_EVENTS. */
function stepEvents(series: Series[]): Event[] {
  const all: Event[] = [];
  for (const s of series) {
    const out: Event[] = [];
    const delta = STEP_DELTA[s.info.pid];
    if (delta === undefined || s.samples.length < 3) continue;
    const v = s.samples.map((x) => x.v);
    const med = v.map((x, i) => median3(v[i - 1] ?? x, x, v[i + 1] ?? x));
    let j = 0;
    for (let i = 1; i < med.length; i++) {
      const mi = s.samples[i]?.m ?? 0;
      while ((s.samples[j]?.m ?? 0) < mi - STEP_WINDOW_MS) j++;
      const a = med[j] ?? 0;
      const b = med[i] ?? 0;
      if (Math.abs(b - a) > delta) {
        out.push({ m: mi, text: `${off(mi)} ${s.info.key} (${s.info.name}) step ${num(a)} → ${num(b)} within 10 s` });
        j = i;
      }
    }
    const first = out[0];
    const last = out[out.length - 1];
    if (first !== undefined && last !== undefined && out.length > PER_PID_EVENTS) {
      all.push({
        m: first.m,
        text: `${off(first.m)}–${off(last.m)} ${s.info.key} (${s.info.name}) ${out.length} steps of more than ${num(delta)} within 10 s (a noisy or oscillating signal)`,
      });
    } else all.push(...out);
  }
  return all;
}

/** The log's label, cleaned; its session name when it has none. */
export function sessionLabel(s: Session): string {
  return cleanText(typeof s.header.label === "string" ? s.header.label : s.header.session, 60);
}

/** The start (wall clock, NaN when unknown), the length and the asked window of a session, in monotonic ms. */
export function sessionWindow(s: Session, opts: Pick<SummaryOptions, "from" | "to">): { start: number; total: number; fromM: number; toM: number } {
  const start = startWall(s.header, s.lines);
  const total = s.lines.find(isEnd)?.m ?? lastM(s.lines);
  const fromM = opts.from === undefined ? 0 : Math.max(0, windowMs("from", opts.from, start));
  const toM = opts.to === undefined ? total : Math.min(total, windowMs("to", opts.to, start));
  if (toM < fromM) throw new BridgeError("invalid_arguments", `"to" (${off(toM)}) is before "from" (${off(fromM)}).`);
  return { start, total, fromM, toM };
}

/** The bucket width the caller asked for, or the smallest that keeps to MAX_BUCKETS rows, with a note that says it was raised. */
function askedBucket(spanSec: number, askedSec: number): { sec: number; note: string } {
  const asked = Math.round(askedSec);
  if (asked >= 1 && spanSec / asked <= MAX_BUCKETS) return { sec: asked, note: "" };
  const sec = NICE_BUCKETS_SEC.find((b) => spanSec / b <= MAX_BUCKETS) ?? NICE_BUCKETS_SEC[NICE_BUCKETS_SEC.length - 1] ?? 86_400;
  return { sec, note: ` (${asked} s asked: raised to ${sec} s, at most ${MAX_BUCKETS} rows)` };
}

/** One bucket width for a table: the one asked for (askedBucket), else the smallest nice one with at most `rows` rows. */
export function bucketSeconds(spanSec: number, rows: number, askedSec?: number): { sec: number; note: string } {
  if (askedSec !== undefined && askedSec > 0) return askedBucket(spanSec, askedSec);
  return { sec: NICE_BUCKETS_SEC.find((b) => spanSec / b <= rows) ?? NICE_BUCKETS_SEC[NICE_BUCKETS_SEC.length - 1] ?? 86_400, note: "" };
}

const SPEED_PID = "0D";

/** The file holds km/h; the summary shows mph. */
const inMph = (l: SampleLine): SampleLine => (l.pid === SPEED_PID ? { ...l, v: mph(l.v) } : l);

/** ` at 01:52 of 04:00` for a log that ended before the time limit in its header. */
function limitText(header: HeaderLine, endM: number): string {
  const limit = typeof header.maxMinutes === "number" ? header.maxMinutes * 60_000 : null;
  return limit === null || endM >= limit ? "" : `, at ${clock(endM)} of ${clock(limit)}`;
}

/** What the engine's fuel system status (coded, so its mean says nothing) read, and a word on the trims when some of it was open loop. */
function fuelStatusLines(series: Series[]): string[] {
  const status = series.find((x) => x.info.key === "fuel_status");
  if (status === undefined) return [];
  const counts = new Map<number, number>();
  for (const x of status.samples) counts.set(x.v, (counts.get(x.v) ?? 0) + 1);
  const out = [`Fuel system status: ${[...counts].map(([v, n]) => `${num(v)} (${fuelStatusText(v)}) ${n} of ${status.samples.length} readings`).join("; ")}.`];
  const open = status.samples.filter((x) => isOpenLoop(x.v));
  const last = open[open.length - 1];
  if (open[0] !== undefined && last !== undefined && series.some((x) => TRIM_KEYS.has(x.info.key))) {
    out.push(`Open loop was read first at ${off(open[0].m)} and last at ${off(last.m)}: the engine does not correct by its O2 sensors then, so fuel trims read in open loop say little about the mixture.`);
  }
  return out;
}

/** Summarises a session as text, at most about 6 000 characters with the default buckets. */
export function summarise(s: Session, opts: SummaryOptions = {}): string {
  const th: Thresholds = { ...DEFAULT_THRESHOLDS, ...opts.thresholds };
  const { start, total, fromM, toM } = sessionWindow(s, opts);
  const windowed = opts.from !== undefined || opts.to !== undefined;
  const inWin = (m: number) => m >= fromM && m <= toM;

  const samples = s.lines.filter(isSample).filter((l) => typeof l.v === "number" && inWin(l.m)).map(inMph);
  const errors = s.lines.filter(isError).filter((l) => inWin(l.m));
  const gaps = s.lines.filter(isGap).filter((g) => g.m1 >= fromM && g.m0 <= toM);
  const end = s.lines.find(isEnd);

  const winMs = Math.max(0, toM - fromM);
  // Monotonic gap time inside the window (rates are per connected monotonic second) …
  const gapMs = gaps.reduce((a, g) => a + Math.max(0, Math.min(g.m1, toM) - Math.max(g.m0, fromM)), 0);
  const connectedSec = Math.max(0.001, (winMs - gapMs) / 1000);
  // … and the gaps' length as the user lived it: a gap wholly in the window by the wall clock.
  const gapShownMs = gaps.reduce((a, g) => a + (g.m0 >= fromM && g.m1 <= toM ? gapLengthMs(g) : Math.max(0, Math.min(g.m1, toM) - Math.max(g.m0, fromM))), 0);

  // Series per PID and module, in PID-table order, ATRV last; the engine's before another module's.
  const byPid = new Map<string, { pid: string; module: string | null; list: SampleLine[] }>();
  for (const x of samples) {
    const module = moduleOf(x);
    const id = `${x.pid} ${module ?? ""}`;
    const one = byPid.get(id) ?? { pid: x.pid, module, list: [] };
    one.list.push(x);
    byPid.set(id, one);
  }
  const infoOf = (pid: string, module: string | null): PidInfo => {
    const i = pid === SPEED_PID ? { ...pidInfo(pid), unit: "mph" } : pidInfo(pid);
    if (module === null) return i;
    return { ...i, key: `${i.key}/${module}`, name: `${i.name}, module ${module}` };
  };
  const series: Series[] = [...byPid.values()]
    .map(({ pid, module, list }) => {
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      for (const x of list) {
        min = Math.min(min, x.v);
        max = Math.max(max, x.v);
        sum += x.v;
      }
      return { info: infoOf(pid, module), samples: list, min, max, mean: sum / list.length };
    })
    .sort((a, b) => a.info.order - b.info.order || a.info.pid.localeCompare(b.info.pid) || a.info.key.localeCompare(b.info.key));

  // Header line.
  const label = sessionLabel(s);
  const preset = cleanText(typeof s.header.preset === "string" ? s.header.preset : "custom", 30);
  const noData = errors.filter((e) => e.status === "no_data").length;
  const other = new Map<string, number>();
  for (const e of errors) if (e.status !== "no_data") other.set(e.status, (other.get(e.status) ?? 0) + 1);
  const otherText =
    other.size === 0
      ? ""
      : ` ${[...other.values()].reduce((a, b) => a + b, 0)} other error line(s) (${[...other.entries()].map(([k, n]) => `${cleanText(k, 30)} ${n}`).join(", ")}).`;
  const head =
    `OBD log "${label}" (preset ${preset}), started ${Number.isNaN(start) ? "?" : localTime(new Date(start))}, ${clock(total)} long, ` +
    (windowed ? `window ${off(fromM)}–${off(toM)}, ` : "") +
    `${samples.length} samples, ${(samples.length / connectedSec).toFixed(1)} per second while connected; ` +
    `${gaps.length} gap(s), ${Math.round(gapShownMs / 1000)} s; ${noData} NO DATA.${otherText}`;

  // Per-PID table.
  const rows = [["PID", "key", "unit", "n", "per s", "min", "mean", "max", "last", "name"]];
  for (const x of series) {
    const last = x.samples[x.samples.length - 1];
    rows.push([
      x.info.pid,
      x.info.key,
      x.info.unit,
      String(x.samples.length),
      (x.samples.length / connectedSec).toFixed(2),
      num(x.min),
      num(x.mean),
      num(x.max),
      last === undefined ? "-" : num(last.v),
      x.info.name,
    ]);
  }
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  const numeric = new Set([3, 4, 5, 6, 7, 8]);
  const table = rows.map((r) =>
    r
      .map((cell, c) => (c === r.length - 1 ? cell : numeric.has(c) ? padLeft(cell, widths[c] ?? 0) : pad(cell, widths[c] ?? 0)))
      .join("  ")
      .trimEnd(),
  );

  // Events.
  const events: Event[] = [...thresholdEvents(series, th), ...stepEvents(series)];
  for (const g of gaps) {
    const att = g.attempts > 0 ? ` (${g.attempts} reconnect attempt${g.attempts === 1 ? "" : "s"})` : "";
    // Why the reconnect took that long: the last failed open's message, when the logger wrote one.
    const why = typeof g.lastError === "string" && g.lastError.length > 0 ? `; last open error: ${cleanText(g.lastError, 160)}` : "";
    events.push({ m: g.m0, text: `${off(g.m0)}–${off(g.m1)} gap ${Math.round(gapLengthMs(g) / 1000)} s: ${cleanText(g.reason, 120)}${att}${why}` });
  }
  const terminal: Event[] = [];
  if (end !== undefined && inWin(end.m)) terminal.push({ m: end.m, text: `${off(end.m)} end: ${cleanText(end.reason, 120)}${limitText(s.header, end.m)}` });
  if (!s.ended && toM >= total) {
    const why = s.torn
      ? "ended without an end line: the last line is torn (the logger was killed mid-write)"
      : "no end line: the log is still running, or it ended without an end line (the logger was killed)";
    terminal.push({ m: total, text: `${off(total)} ${why}` });
  }
  events.sort((a, b) => a.m - b.m);
  const eventLines = events.slice(0, MAX_EVENTS).map((e) => `- ${e.text}`);
  if (events.length > MAX_EVENTS) eventLines.push(`- … ${events.length - MAX_EVENTS} more events (narrow with from/to)`);
  eventLines.push(...terminal.map((e) => `- ${e.text}`));
  if (eventLines.length === 0) eventLines.push("- none");

  const cold = s.header.preset === "coldstart" ? ["", ...coldStartLines(coldStart(s.lines), total > COLD_MINUTES_SHOWN * 60_000)] : [];
  const fixed = [head, "", ...table, ...fuelStatusLines(series), "", "Events:", ...eventLines, ...cold].join("\n");
  if (series.length === 0) return `${fixed}\n\nNo samples in this window.`;

  // Buckets: the smallest width that fits, unless the caller set one.
  const firstM = Math.min(...series.map((x) => x.samples[0]?.m ?? Infinity));
  const lastSampleM = Math.max(...series.map((x) => x.samples[x.samples.length - 1]?.m ?? 0));
  const spanSec = Math.max(1, (lastSampleM - firstM) / 1000);
  let note = "";
  let candidates: number[];
  if (opts.bucketSec !== undefined && opts.bucketSec > 0) {
    const asked = askedBucket(spanSec, opts.bucketSec);
    note = asked.note;
    candidates = [asked.sec];
  } else {
    const target = spanSec / TARGET_BUCKETS;
    candidates = NICE_BUCKETS_SEC.filter((b) => b >= target);
    if (candidates.length === 0) candidates = [NICE_BUCKETS_SEC[NICE_BUCKETS_SEC.length - 1] ?? 86_400];
  }
  let out = "";
  for (const b of candidates) {
    out = `${fixed}\n\n${bucketTable(series, b * 1000, firstM, lastSampleM, note)}`;
    if (out.length <= SUMMARY_TARGET_CHARS) break;
  }
  return out;
}

/** The readings a `coldstart` log is for (spec §9): idle speed, coolant and fuel trims from key-on. Numbers only, no verdict. */
export interface ColdStart {
  /** RPM per 10 s for 2 minutes from the first sample above 400 rpm; `fromSec` from the log's start. Buckets with no sample, or under 10 s of log, are left out. */
  idle: { fromSec: number; mean: number; min: number; max: number; n: number }[];
  /** Coolant mean per minute of the log's first 30 (minutes with no sample, or under 10 s of log, left out); the calculated rise from the minute before, null when that minute has no sample or this one holds under 50 s of log. */
  coolant: { minute: number; mean: number; risePerMin: number | null }[];
  /** The first coolant sample at or above 80 °C, else the last coolant sample; null with no coolant sample. */
  to80: { sec: number } | { lastC: number; atSec: number } | null;
  /** Fuel-trim means per minute of the log's first 30 (minutes with no trim sample, or under 10 s of log, left out); null where that trim has no sample in the minute. */
  trims: { minute: number; stftB1: number | null; stftB2: number | null; ltftB1: number | null; ltftB2: number | null }[];
  /** Of the PIDs above, whose readings these are when not the engine's, and how many were left out (`oneModulePerPid`). */
  modules: string[];
}

const COLD_PIDS = new Set(["0C", "05", "06", "07", "08", "09"]);

const IDLE_BUCKET_MS = 10_000;
const IDLE_BUCKETS = 12;
const WARM_C = 80;
/** The coolant and trim tables cover at most this many minutes, so a long log stays readable. */
const COLD_MINUTES_SHOWN = 30;

/** A minute or an idle bucket after the first that holds less than this much of the log (its last few seconds) is not shown. */
const MIN_SPAN_MS = 10_000;

/** A minute that holds less than this much of the log (the last one) prints its coolant mean but no calculated rise. */
const RISE_SPAN_MS = 50_000;

/** Mean per minute of the samples, keyed by minute; minutes past COLD_MINUTES_SHOWN, and a last minute after the first with under MIN_SPAN_MS of log before `endM`, are dropped. */
function perMinute(list: SampleLine[], endM: number): Map<number, number> {
  const acc = new Map<number, { sum: number; n: number }>();
  for (const x of list) {
    const k = Math.floor(x.m / 60_000);
    if (k >= COLD_MINUTES_SHOWN || (k > 0 && endM - k * 60_000 < MIN_SPAN_MS)) continue;
    const a = acc.get(k) ?? { sum: 0, n: 0 };
    a.sum += x.v;
    a.n++;
    acc.set(k, a);
  }
  return new Map([...acc].map(([k, a]) => [k, a.sum / a.n]));
}

/** The cold-start readings of a session's lines; null when the log has neither an rpm nor a coolant sample. */
export function coldStart(lines: SessionLine[]): ColdStart | null {
  const { kept, notes } = oneModulePerPid(lines.filter(isSample).filter((l) => COLD_PIDS.has(l.pid) && typeof l.v === "number" && Number.isFinite(l.v) && typeof l.m === "number"));
  const by = (pid: string) => kept.filter((l) => l.pid === pid);
  const rpm = by("0C");
  const coolant = by("05");
  if (rpm.length === 0 && coolant.length === 0) return null;
  const endM = lines.find(isEnd)?.m ?? lastM(lines);

  const idle: ColdStart["idle"] = [];
  const started = rpm.find((x) => x.v > ENGINE_RUNNING_RPM);
  if (started !== undefined) {
    const from = Math.floor(started.m / 1000) * 1000;
    for (let k = 0; k < IDLE_BUCKETS; k++) {
      const lo = from + k * IDLE_BUCKET_MS;
      const inB = rpm.filter((x) => x.m >= lo && x.m < lo + IDLE_BUCKET_MS).map((x) => x.v);
      if (inB.length === 0 || (k > 0 && endM - lo < MIN_SPAN_MS)) continue;
      idle.push({ fromSec: lo / 1000, mean: inB.reduce((a, b) => a + b, 0) / inB.length, min: Math.min(...inB), max: Math.max(...inB), n: inB.length });
    }
  }

  const cm = perMinute(coolant, endM);
  const coolantRows = [...cm.keys()]
    .sort((a, b) => a - b)
    .map((minute) => {
      const mean = cm.get(minute) ?? 0;
      const prev = cm.get(minute - 1);
      // A minute with under RISE_SPAN_MS of log (the last one) has a mean of its start only: its rise would read low.
      const short = endM - minute * 60_000 < RISE_SPAN_MS;
      return { minute, mean, risePerMin: prev === undefined || short ? null : mean - prev };
    });

  const warm = coolant.find((x) => x.v >= WARM_C);
  const last = coolant[coolant.length - 1];
  const to80: ColdStart["to80"] = warm !== undefined ? { sec: warm.m / 1000 } : last !== undefined ? { lastC: last.v, atSec: last.m / 1000 } : null;

  const t = { stftB1: perMinute(by("06"), endM), stftB2: perMinute(by("08"), endM), ltftB1: perMinute(by("07"), endM), ltftB2: perMinute(by("09"), endM) };
  const minutes = [...new Set(Object.values(t).flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
  const trims = minutes.map((minute) => ({
    minute,
    stftB1: t.stftB1.get(minute) ?? null,
    stftB2: t.stftB2.get(minute) ?? null,
    ltftB1: t.ltftB1.get(minute) ?? null,
    ltftB2: t.ltftB2.get(minute) ?? null,
  }));
  return { idle, coolant: coolantRows, to80, trims, modules: notes };
}

/** Columns: the first left-aligned, the rest right-aligned. */
export function columns(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length))) ?? [];
  return rows.map((r) => r.map((cell, c) => (c === 0 ? pad(cell, widths[c] ?? 0) : padLeft(cell, widths[c] ?? 0))).join("  ").trimEnd());
}

const orDash = (v: number | null) => (v === null ? "–" : num(v));
const signed = (v: number) => (v > 0 ? `+${num(v)}` : num(v));

/** The cold-start section, headed `Cold start (readings only):`; `long`: the log runs past COLD_MINUTES_SHOWN. */
function coldStartLines(c: ColdStart | null, long: boolean): string[] {
  if (c === null) return ["Cold start (readings only): no rpm or coolant sample in this log."];
  const out = ["Cold start (readings only):"];
  if (c.modules.length > 0) out.push(`Modules: ${c.modules.join("; ")}.`);
  if (c.idle.length === 0) out.push("Idle speed: no rpm sample above 400 rpm in this log.");
  else {
    out.push("Idle speed (rpm) per 10 s for 2 minutes from the first sample above 400 rpm:");
    out.push(...columns([["time", "mean", "min", "max", "n"], ...c.idle.map((b) => [off(b.fromSec * 1000), num(b.mean), num(b.min), num(b.max), String(b.n)])]));
  }
  if (c.coolant.length === 0) out.push("Coolant: no sample in this log.");
  else {
    out.push(`Coolant (°C) per minute${long ? `, the first ${COLD_MINUTES_SHOWN} minutes` : ""}:`);
    out.push(...columns([["minute", "mean", "calculated rise per min"], ...c.coolant.map((r) => [off(r.minute * 60_000), num(r.mean), r.risePerMin === null ? "–" : signed(r.risePerMin)])]));
    if (c.to80 !== null)
      out.push(
        "sec" in c.to80
          ? `Coolant reached ${WARM_C} °C at ${off(c.to80.sec * 1000)}.`
          : `Coolant did not reach ${WARM_C} °C in this log: last ${num(c.to80.lastC)} °C at ${off(c.to80.atSec * 1000)}.`,
      );
  }
  if (c.trims.length === 0) out.push("Fuel trims: no sample in this log.");
  else {
    out.push(`Fuel trims (%) per minute, mean${long ? `, the first ${COLD_MINUTES_SHOWN} minutes` : ""}:`);
    out.push(
      ...columns([
        ["minute", "stft_b1", "stft_b2", "ltft_b1", "ltft_b2"],
        ...c.trims.map((r) => [off(r.minute * 60_000), orDash(r.stftB1), orDash(r.stftB2), orDash(r.ltftB1), orDash(r.ltftB2)]),
      ]),
    );
  }
  return out;
}

/** `30 s`, `5 min`, `1 h`. */
function width(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}

/** min/mean/max per bucket: the mean, and `min..max` where the bucket's range is wide (over a quarter of the PID's range in the window). */
function bucketTable(series: Series[], bMs: number, firstM: number, lastM: number, note: string): string {
  const k0 = Math.floor(firstM / bMs);
  const k1 = Math.floor(lastM / bMs);
  const cols = series.map((x) => {
    const cells: string[] = [];
    const range = x.max - x.min;
    let i = 0;
    for (let k = k0; k <= k1; k++) {
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      let n = 0;
      while (i < x.samples.length && (x.samples[i]?.m ?? 0) < (k + 1) * bMs) {
        const v = x.samples[i]?.v ?? 0;
        min = Math.min(min, v);
        max = Math.max(max, v);
        sum += v;
        n++;
        i++;
      }
      if (n === 0) cells.push("-");
      else cells.push(range > 0 && max - min > range / 4 ? `${num(sum / n)} ${num(min)}..${num(max)}` : num(sum / n));
    }
    return { title: x.info.key, cells };
  });
  const times: string[] = [];
  for (let k = k0; k <= k1; k++) times.push(off(k * bMs));
  const tw = Math.max(4, ...times.map((t) => t.length));
  const widths = cols.map((c) => Math.max(c.title.length, ...c.cells.map((x) => x.length)));
  const line = (first: string, cells: string[]) =>
    [pad(first, tw), ...cells.map((c, i) => pad(c, widths[i] ?? 0))].join("  ").trimEnd();
  const out = [
    `Per ${width(bMs)} bucket${note}: mean, and min..max where the range is wide.`,
    line("time", cols.map((c) => c.title)),
  ];
  times.forEach((t, r) => out.push(line(t, cols.map((c) => c.cells[r] ?? "-"))));
  return out.join("\n");
}

/** The first and last `PEEK_BYTES` of a file (the whole file when it is small). */
function peek(path: string, size: number): { head: string; tail: string } {
  if (size <= 2 * PEEK_BYTES) {
    const all = readFileSync(path, "utf8");
    return { head: all, tail: all };
  }
  const fd = openSync(path, "r");
  try {
    const h = Buffer.alloc(PEEK_BYTES);
    const t = Buffer.alloc(PEEK_BYTES);
    readSync(fd, h, 0, PEEK_BYTES, 0);
    readSync(fd, t, 0, PEEK_BYTES, size - PEEK_BYTES);
    return { head: h.toString("utf8"), tail: t.toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

/** Sessions in `dir`, newest first; files that are not OBD logs are skipped. Reads only each file's start and end. */
export function listSessions(dir: string): SessionListing[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: SessionListing[] = [];
  for (const file of names) {
    if (!file.endsWith(".jsonl")) continue;
    const path = join(dir, file);
    let size: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    let head: string;
    let tail: string;
    try {
      ({ head, tail } = peek(path, size));
    } catch {
      continue; // Removed or unreadable since the listing.
    }
    const headLines = head.split("\n");
    const header = asHeader(parseLine(headLines[0] ?? ""));
    if (header === null) continue;
    // The last complete line: a torn last fragment (no newline) is skipped; the tail's first piece may be cut.
    const tailParts = tail.split("\n");
    let last: SessionLine | null = parseLine(tailParts.pop() ?? "");
    for (let i = tailParts.length - 1; i >= 0 && last === null; i--) {
      const l = parseLine(tailParts[i] ?? "");
      if (l !== null) last = l;
    }
    const firstTimed = headLines.slice(1).map(parseLine).find((l): l is SessionLine => l !== null && typeof (l as { t?: unknown }).t === "string");
    const derived = firstTimed === undefined ? NaN : Date.parse((firstTimed as { t: string }).t) - mOf(firstTimed);
    const started = typeof header.started === "string" ? header.started : Number.isNaN(derived) ? "" : new Date(derived).toISOString();
    const endM = last === null || asHeader(last) !== null ? 0 : isGap(last) ? last.m1 : mOf(last);
    out.push({
      name: file.slice(0, -".jsonl".length),
      label: typeof header.label === "string" ? header.label : "",
      started,
      lengthSec: Math.round(endM / 100) / 10,
      preset: typeof header.preset === "string" ? header.preset : "",
      bytes: size,
      ended: last !== null && isEnd(last),
    });
  }
  return out.sort((a, b) => b.started.localeCompare(a.started) || b.name.localeCompare(a.name));
}
