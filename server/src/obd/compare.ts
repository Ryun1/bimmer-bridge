import { cleanText } from "../errors.js";
import { localTime } from "../formatCommon.js";
import type { GapLine, SessionLine } from "./sessionFile.js";
import { clock, columns, isEnd, isGap, isSample, lastM, oneModulePerPid, startWall, type Session } from "./summary.js";

/**
 * Compares the fuel trims of two OBD logs by operating cell
 * (docs/history/specs/2026-12-21-obd-log-compare-design.md §4). Two drives never line up by time,
 * so each short-term trim sample is joined to the nearest RPM, load, coolant, fuel system status
 * and long-term trim sample of its own log, filtered (warm, closed loop) and put in a cell of RPM
 * band and load band; the answer gives each cell's means in both logs and the difference of the
 * totals, `b − a`. Readings only: no verdict.
 */

/** How far, in ms, a sample may be from the short-term trim sample it is joined to. */
export const HOLD_MS = { rpm: 5_000, load: 5_000, fuel_status: 15_000, coolant: 60_000, ltft: 60_000 } as const;
/** Coolant at or above this is a warm engine. */
export const WARM_C = 80;
/**
 * PID 03's first byte when fuel system 1 runs closed loop on its O2 sensors. The log holds that
 * byte only (pids.ts `fuel_status`), not the second fuel system's, so both banks are filtered on
 * it and the answer says so.
 */
export const CLOSED_LOOP = 2;
/** A cell with fewer samples than this in either log gets `too few` in place of a difference. */
export const MIN_CELL_SAMPLES = 10;

const PID = { fuel_status: "03", load: "04", coolant: "05", rpm: "0C" } as const;
const BANKS = [
  { bank: 1, stft: "06", ltft: "07" },
  { bank: 2, stft: "08", ltft: "09" },
] as const;

/** Every PID the comparison reads. */
const USED_PIDS = new Set<string>([...Object.values(PID), ...BANKS.flatMap((b) => [b.stft, b.ltft])]);

const RPM_BANDS = ["idle <1000", "1000–1999", "2000–2999", "3000+"];
const LOAD_BANDS = ["load <30", "load 30–59", "load 60+"];
const rpmBand = (rpm: number) => (rpm < 1000 ? 0 : rpm < 2000 ? 1 : rpm < 3000 ? 2 : 3);
const loadBand = (load: number) => (load < 30 ? 0 : load < 60 ? 1 : 2);

/** Why a short-term sample was not used, in the order the checks run and the answer lists them. */
const REASONS = ["no RPM near", "no load near", "no coolant near", "cold", "no fuel status near", "open loop", "no long-term trim near"] as const;
type Reason = (typeof REASONS)[number];

/** One PID's samples, in time order. */
interface Series {
  m: number[];
  v: number[];
}

interface Log {
  series: Map<string, Series>;
  /** The gap lines, in time order. */
  gaps: GapLine[];
  /** Whose readings were used or left out, when any was not the engine's (summary.ts `oneModulePerPid`). */
  notes: string[];
}

function readLog(lines: SessionLine[]): Log {
  const rows = new Map<string, { m: number; v: number }[]>();
  // A line of another shape, or a value that is not a number, is not a reading.
  const readings = lines
    .filter(isSample)
    .filter((l) => typeof l.pid === "string" && Number.isFinite(l.m) && Number.isFinite(l.v))
    .map((l) => ({ ...l, pid: l.pid.toUpperCase() }));
  const { kept, notes } = oneModulePerPid(readings.filter((l) => USED_PIDS.has(l.pid)));
  for (const l of kept) {
    const pid = l.pid;
    const list = rows.get(pid) ?? [];
    list.push({ m: l.m, v: l.v });
    rows.set(pid, list);
  }
  const series = new Map<string, Series>();
  for (const [pid, list] of rows) {
    list.sort((x, y) => x.m - y.m);
    series.set(pid, { m: list.map((x) => x.m), v: list.map((x) => x.v) });
  }
  const gaps = lines.filter(isGap).filter((g) => typeof g.m0 === "number" && typeof g.m1 === "number");
  gaps.sort((x, y) => x.m0 - y.m0);
  return { series, gaps, notes };
}

/** Whether a gap lies between the two times. */
function gapBetween(gaps: GapLine[], m1: number, m2: number): boolean {
  const lo = Math.min(m1, m2);
  const hi = Math.max(m1, m2);
  for (const g of gaps) {
    if (g.m0 >= hi) return false;
    if (g.m1 > lo) return true;
  }
  return false;
}

/** The value of the series' sample nearest `m` (the earlier one on a tie), within `holdMs` and with no gap between; else null. */
function nearest(s: Series | undefined, m: number, holdMs: number, gaps: GapLine[]): number | null {
  if (s === undefined || s.m.length === 0) return null;
  // The first index whose time is at or after m.
  let lo = 0;
  let hi = s.m.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((s.m[mid] ?? Infinity) < m) lo = mid + 1;
    else hi = mid;
  }
  const usable = (i: number): number | null => {
    const at = s.m[i];
    const v = s.v[i];
    if (at === undefined || v === undefined) return null;
    const d = Math.abs(at - m);
    return d <= holdMs && !gapBetween(gaps, at, m) ? d : null;
  };
  const before = usable(lo - 1);
  const after = usable(lo);
  if (before === null && after === null) return null;
  const pick = after === null || (before !== null && before <= after) ? lo - 1 : lo;
  return s.v[pick] ?? null;
}

interface Cell {
  n: number;
  stft: number;
  ltft: number;
}

interface BankResult {
  /** The log holds this bank's short-term trim. */
  hasStft: boolean;
  /** The log holds this bank's long-term trim. */
  hasLtft: boolean;
  /** By cell index: RPM band × 3 + load band, or the RPM band alone. */
  cells: Map<number, Cell>;
}

interface Analysis {
  all: number;
  used: number;
  unused: Map<Reason, number>;
  banks: BankResult[];
}

function analyse(log: Log, useLoad: boolean): Analysis {
  const { series, gaps } = log;
  const rpm = series.get(PID.rpm);
  const load = series.get(PID.load);
  const coolant = series.get(PID.coolant);
  const status = series.get(PID.fuel_status);
  const out: Analysis = { all: 0, used: 0, unused: new Map(), banks: [] };
  const skip = (r: Reason) => out.unused.set(r, (out.unused.get(r) ?? 0) + 1);

  for (const b of BANKS) {
    const stft = series.get(b.stft);
    const ltft = series.get(b.ltft);
    const res: BankResult = { hasStft: stft !== undefined, hasLtft: ltft !== undefined, cells: new Map() };
    out.banks.push(res);
    if (stft === undefined) continue;
    for (let i = 0; i < stft.m.length; i++) {
      const m = stft.m[i];
      const v = stft.v[i];
      if (m === undefined || v === undefined) continue;
      out.all++;
      const r = nearest(rpm, m, HOLD_MS.rpm, gaps);
      if (r === null) {
        skip("no RPM near");
        continue;
      }
      let cell = rpmBand(r);
      if (useLoad) {
        const l = nearest(load, m, HOLD_MS.load, gaps);
        if (l === null) {
          skip("no load near");
          continue;
        }
        cell = cell * LOAD_BANDS.length + loadBand(l);
      }
      if (coolant !== undefined) {
        const c = nearest(coolant, m, HOLD_MS.coolant, gaps);
        if (c === null) {
          skip("no coolant near");
          continue;
        }
        if (c < WARM_C) {
          skip("cold");
          continue;
        }
      }
      if (status !== undefined) {
        const s = nearest(status, m, HOLD_MS.fuel_status, gaps);
        if (s === null) {
          skip("no fuel status near");
          continue;
        }
        if (s !== CLOSED_LOOP) {
          skip("open loop");
          continue;
        }
      }
      let lt = 0;
      if (ltft !== undefined) {
        const x = nearest(ltft, m, HOLD_MS.ltft, gaps);
        if (x === null) {
          skip("no long-term trim near");
          continue;
        }
        lt = x;
      }
      const acc = res.cells.get(cell) ?? { n: 0, stft: 0, ltft: 0 };
      acc.n++;
      acc.stft += v;
      acc.ltft += lt;
      res.cells.set(cell, acc);
      out.used++;
    }
  }
  return out;
}

/** One decimal, never `-0.0`. */
function one(v: number): string {
  const s = v.toFixed(1);
  return s === "-0.0" ? "0.0" : s;
}

function signed(v: number): string {
  const s = one(v);
  return v > 0 && s !== "0.0" ? `+${s}` : s;
}

const hasAny = (log: Log, pid: string) => log.series.has(pid);

/** `a: <session> "<label>" (preset <p>), started <local time>, <length> long; filters: …` */
function logLine(id: "a" | "b", s: Session, log: Log): string {
  const start = startWall(s.header, s.lines);
  const total = s.lines.find(isEnd)?.m ?? lastM(s.lines);
  const session = cleanText(String(s.header.session), 80);
  const label = cleanText(typeof s.header.label === "string" ? s.header.label : String(s.header.session), 60);
  const preset = cleanText(typeof s.header.preset === "string" ? s.header.preset : "custom", 30);
  const warm = hasAny(log, PID.coolant) ? `warm (coolant ≥ ${WARM_C} °C)` : "not by temperature (no coolant in this log)";
  const loop = hasAny(log, PID.fuel_status) ? `closed loop (fuel system 1 status ${CLOSED_LOOP}, used for both banks)` : "closed loop not known (no fuel status in this log)";
  return `${id}: ${session} "${label}" (preset ${preset}), started ${Number.isNaN(start) ? "?" : localTime(new Date(start))}, ${clock(total)} long; filters: ${warm}; ${loop}.`;
}

function usedText(id: string, x: Analysis): string {
  const why = REASONS.filter((r) => (x.unused.get(r) ?? 0) > 0).map((r) => `${x.unused.get(r)} ${r}`);
  return `${id} ${x.used} of ${x.all}${why.length > 0 ? ` (${why.join(", ")})` : ""}`;
}

const both = (ids: string[]) => ids.join(" and ");

/** The two logs' fuel trims by operating cell, as text. `a` and `b` are parsed session files (summary.ts `readSession`). */
export function compareSessions(a: Session, b: Session): string {
  const la = readLog(a.lines);
  const lb = readLog(b.lines);
  const out = ["OBD log comparison: fuel trims by operating cell (readings only). Difference = b − a.", logLine("a", a, la), logLine("b", b, lb)];
  for (const [id, log] of [["a", la], ["b", lb]] as const) if (log.notes.length > 0) out.push(`${id}, modules: ${log.notes.join("; ")}.`);
  if (hasAny(la, PID.coolant) !== hasAny(lb, PID.coolant) || hasAny(la, PID.fuel_status) !== hasAny(lb, PID.fuel_status)) {
    out.push("Note: the two logs are not filtered alike.");
  }

  const stftIn = (log: Log) => BANKS.some((bk) => hasAny(log, bk.stft));
  const without = [...(stftIn(la) ? [] : ["a"]), ...(stftIn(lb) ? [] : ["b"])];
  if (without.length > 0) {
    out.push(`No fuel trims to compare: ${both(without)} ${without.length === 1 ? "holds" : "hold"} no short-term fuel trim.`);
    return out.join("\n");
  }

  const noLoad = [...(hasAny(la, PID.load) ? [] : ["a"]), ...(hasAny(lb, PID.load) ? [] : ["b"])];
  const useLoad = noLoad.length === 0;
  const xa = analyse(la, useLoad);
  const xb = analyse(lb, useLoad);
  out.push(`Short-term trim samples used: ${usedText("a", xa)}; ${usedText("b", xb)}.`);
  out.push(useLoad ? "Cells: RPM band and load band." : `Cells: RPM band only (no load in ${both(noLoad)}).`);
  out.push("Total = short-term + long-term trim.");
  for (const [id, x] of [
    ["a", xa],
    ["b", xb],
  ] as const) {
    const withStft = x.banks.filter((r) => r.hasStft);
    const lacking = x.banks.flatMap((r, i) => (r.hasStft && !r.hasLtft ? [BANKS[i]?.bank ?? i + 1] : []));
    if (lacking.length === 0) continue;
    const which = lacking.length < withStft.length ? ` for bank ${lacking.join(" and ")}` : "";
    out.push(`${id} has no long-term trim${which}: its total${which === "" ? "" : " there"} is the short-term trim.`);
  }
  // A total with the long-term trim against one without it differs by that trim, which is not a change between the logs.
  const oneSided = (i: number) => {
    const ra = xa.banks[i];
    const rb = xb.banks[i];
    return ra !== undefined && rb !== undefined && ra.hasStft && rb.hasStft && ra.hasLtft !== rb.hasLtft;
  };
  if (BANKS.some((_, i) => oneSided(i))) out.push("No difference is given (n/a) for a bank where only one log has the long-term trim.");

  const cellName = (i: number) => (useLoad ? `${RPM_BANDS[Math.floor(i / LOAD_BANDS.length)]}, ${LOAD_BANDS[i % LOAD_BANDS.length]}` : (RPM_BANDS[i] ?? "?"));
  const side = (r: BankResult, c: Cell | undefined): string[] => {
    if (c === undefined || c.n === 0) return ["0", "-", "-", "-"];
    const st = c.stft / c.n;
    const lt = c.ltft / c.n;
    return [String(c.n), one(st), r.hasLtft ? one(lt) : "-", one(st + lt)];
  };
  BANKS.forEach((bk, i) => {
    const ra = xa.banks[i];
    const rb = xb.banks[i];
    if (ra === undefined || rb === undefined || (!ra.hasStft && !rb.hasStft)) return;
    out.push("");
    const keys = [...new Set([...ra.cells.keys(), ...rb.cells.keys()])].sort((x, y) => x - y);
    if (keys.length === 0) {
      out.push(`Bank ${bk.bank}: no sample passed the filters.`);
      return;
    }
    const rows = [["cell", "n a", "STFT a", "LTFT a", "total a", "n b", "STFT b", "LTFT b", "total b", "diff"]];
    for (const k of keys) {
      const ca = ra.cells.get(k);
      const cb = rb.cells.get(k);
      const enough = ca !== undefined && cb !== undefined && ca.n >= MIN_CELL_SAMPLES && cb.n >= MIN_CELL_SAMPLES;
      const diff = !enough ? "too few" : oneSided(i) ? "n/a" : signed((cb.stft + cb.ltft) / cb.n - (ca.stft + ca.ltft) / ca.n);
      rows.push([cellName(k), ...side(ra, ca), ...side(rb, cb), diff]);
    }
    out.push(`Bank ${bk.bank} (%):`, ...columns(rows));
  });
  return out.join("\n");
}
