import type { DashboardPid } from "./dashboard.js";
import { pidByKey, type PidDef } from "./pids.js";
import { DEFAULT_THRESHOLDS } from "./summary.js";

/**
 * The live page's `log.pids` (spec 4.3, docs/history/specs/2026-12-21-obd-live-dashboard-design.md):
 * each `pid` a sample of a log can carry, in display order, with a dial's scale where it has one and
 * the summary's thresholds (`DEFAULT_THRESHOLDS`), so the page and `obd_log_read` agree. The
 * thresholds are display only: nothing acts on them.
 */

export interface DashboardPidsOptions {
  /** battery.warnBelowVolts: the port voltage's threshold (else the summary's 12.2). */
  warnBelowVolts?: number | undefined;
}

/** The dial's scale by PID key; a key not here (the coded ones, counters) has no dial. */
const SCALES: Record<string, [number, number]> = {
  rpm: [0, 7000],
  speed: [0, 260],
  load: [0, 100],
  throttle: [0, 100],
  fuel_level: [0, 100],
  coolant: [0, 130],
  iat: [-20, 80],
  ambient: [-20, 80],
  stft_b1: [-30, 30],
  stft_b2: [-30, 30],
  ltft_b1: [-30, 30],
  ltft_b2: [-30, 30],
  maf: [0, 300],
  map: [0, 255],
  baro: [60, 110],
  timing: [-20, 60],
  ecu_volts: [10, 16],
  volts: [10, 16],
};

function scale(key: string): [number, number] | undefined {
  if (/^o2_b\d+s\d+$/.test(key)) return [0, 1.275];
  if (/^lambda_(i_)?b\d+s\d+$/.test(key)) return [0, 2];
  return SCALES[key];
}

/** The thresholds of a key, from the summary's: coolant, the trims, the port voltage. */
function thresholds(key: string, voltsLow: number): { warnAbove?: number; warnBelow?: number } {
  if (key === "coolant") return { warnAbove: DEFAULT_THRESHOLDS.coolantHighC };
  if (/^stft_b\d$/.test(key)) return { warnAbove: DEFAULT_THRESHOLDS.stftAbsPct, warnBelow: -DEFAULT_THRESHOLDS.stftAbsPct };
  if (/^ltft_b\d$/.test(key)) return { warnAbove: DEFAULT_THRESHOLDS.ltftAbsPct, warnBelow: -DEFAULT_THRESHOLDS.ltftAbsPct };
  if (key === "volts") return { warnBelow: voltsLow };
  return {};
}

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

function entry(pid: string, key: string, name: string, unit: string, weight: number, voltsLow: number): DashboardPid {
  const s = scale(key);
  return { pid, key, name, unit, weight, ...(s === undefined ? {} : { min: s[0], max: s[1] }), ...thresholds(key, voltsLow) };
}

/**
 * `log.pids` for a log of `defs` (the header's PIDs, in its order): those, then engine speed when
 * the log does not hold it (the logger reads it with every voltage for the engine-off rule), then
 * the port voltage (`ATRV`). The two the logger adds have weight 0.
 */
export function dashboardPids(defs: readonly { def: PidDef; weight: number }[], opts: DashboardPidsOptions = {}): DashboardPid[] {
  const voltsLow = opts.warnBelowVolts ?? DEFAULT_THRESHOLDS.voltsLow;
  const out = defs.map(({ def, weight }) => entry(hex2(def.pid), def.key, def.name, def.unit, weight, voltsLow));
  if (!defs.some(({ def }) => def.key === "rpm")) {
    const rpm = pidByKey("rpm");
    if (rpm !== undefined) out.push(entry(hex2(rpm.pid), rpm.key, rpm.name, rpm.unit, 0, voltsLow));
  }
  out.push(entry("ATRV", "volts", "Voltage at the OBD port (ATRV)", "V", 0, voltsLow));
  return out;
}
