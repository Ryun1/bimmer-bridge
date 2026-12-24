import { cleanText } from "../errors.js";
import { formatKm, storedTime } from "../formatCommon.js";
import { fuelStatusText, isOpenLoop, mph, TRIM_KEYS } from "./pids.js";
import type { SessionListing } from "./summary.js";

/**
 * Text for the obd_* tools and the bimmer-bridge-obdlog CLI, from the obdlogd results
 * (protocol.ts, daemon.ts). Codes only: no fault code is given a text (owner's decision 2026-12-15).
 */

/** The last line of every obd_health answer. */
export const UNPLUG_LINE = "Unplug the reader when the car is parked: it draws up to 15 mA with no power switch.";

/** The last line of every obd_log_stop answer: the reader in the port keeps the DME and the EGS awake. */
export const STOP_UNPLUG_LINE = "Unplug the reader when you are done: it keeps the engine and gearbox modules answering with the key out.";

/** Trims (06 to 09) and throttle (11): read when asked even when the car's 0100 list leaves them out (2026-12-20). */
const READ_THOUGH_UNLISTED = ["06", "07", "08", "09", "11"];
const UNLISTED_NOTE = "PIDs the car does not list are still read when asked: on this car the engine answers 06 to 09 and 11 though its list omits them.";

/** Where obd_health's voltage comes from, as batteryGuard.ts names a reading. */
export const PORT_VOLTS_SOURCE = "ATRV, at the OBD port";

export interface HealthResult {
  reader: string;
  elm: string;
  protocol: string | null;
  dpn: string;
  volts: number | null;
  sources: string[];
  supported: { pid: string; key: string | null; name: string | null }[];
  vin: string | null;
  log: { running: boolean; session?: string };
}

export interface ReadValue {
  pid: string;
  key: string;
  name: string;
  unit: string;
  value: number | null;
  status?: string;
}

export interface ReadResult {
  /** `ATRV` at the start of the read; null when not read (an older recorder, or no answer). */
  volts?: number | null;
  values: ReadValue[];
}

export interface DtcResult {
  volts?: number | null;
  /** Lit when any module says so; null when none answered `01 01`. */
  mil: boolean | null;
  /** The modules' stored-code counts together. */
  count: number | null;
  /** What each module that answered `01 01` said; absent from an older recorder, which gave the first module's only. */
  modules?: { source: string; mil: boolean; count: number }[];
  stored: { source: string; codes: string[] }[];
  pending: { source: string; codes: string[] }[];
  /** `source`: the module it is from (absent from an older recorder). `incomplete`: the reader stopped answering part-way, so the rest was not asked. */
  freezeFrame: { dtc: string | null; source?: string; values: ReadValue[]; incomplete?: boolean };
}

export interface LogStartResult {
  session: string;
  preset: string;
  label: string;
  pids: { pid: string; key: string; name: string; unit: string; weight: number }[];
  voltageEverySec: number;
  maxMinutes?: number;
  estimatedRatePerSec: Record<string, number>;
  /** The live page's address, while the recorder serves it. */
  dashboardUrl?: string;
}

export interface LogStatusResult {
  running: boolean;
  session?: string;
  label?: string;
  preset?: string;
  startedAt?: string;
  elapsedMs?: number;
  samples: number;
  gaps: number;
  pids: { pid: string; key: string; name: string; unit: string; ratePerSec: number; last?: { v: number; t: string; src?: string } }[];
  endReason?: string | null;
  /** The time limit it was started with; absent with none, or from an older recorder. */
  maxMinutes?: number;
  /** The live page's address, while the recorder serves it (also after the log has ended). */
  dashboardUrl?: string;
}

export interface LogStopResult {
  stopped: boolean;
  /** A log was starting, or waited behind the one that was stopped: it was cancelled. */
  starting?: boolean;
  session?: string;
  endReason?: string | null;
  /** How long it ran, and the time limit it was started with (absent with none). Both absent from an older recorder. */
  elapsedMs?: number;
  maxMinutes?: number;
  summary?: string;
}

const PROTOCOLS: Record<string, string> = {
  iso9141: "ISO 9141-2",
  kwp: "ISO 14230-4 (KWP2000)",
  can: "ISO 15765-4 (CAN)",
};

const t = (s: string, max = 80) => cleanText(s, max);

/** A number as the tools print it: at most three decimals, no trailing zeros. */
function num(v: number): string {
  return String(Math.round(v * 1000) / 1000);
}

/** A PID's value with its unit: speed and distance in miles first, a coded value with what it means. */
function withUnit(v: number, unit: string, key: string): string {
  if (key === "fuel_status") return `${num(v)} (${fuelStatusText(v)})`;
  if (unit === "km/h") return `${num(mph(v))} mph (${num(v)} km/h)`;
  if (unit === "km") return formatKm(v);
  return unit === "" ? num(v) : `${num(v)} ${unit}`;
}

/** 0 s, 42 s, 12 min 05 s, 1 h 02 min. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
}

/** The low-voltage warning in batteryGuard.ts's words, for the port voltage; null when there is none. */
export function portVoltsWarning(volts: number | null, warnBelowVolts: number | undefined): string | null {
  if (volts === null || warnBelowVolts === undefined || volts >= warnBelowVolts) return null;
  return `WARNING: battery ${volts} V (${PORT_VOLTS_SOURCE}) is below ${warnBelowVolts} V: keep this read short; there is no charger at the car.`;
}

/** The VIN's last characters, enough to tell the car by; the whole of it only when asked for (`how`: with what). */
function vinText(vin: string, full: boolean, how: string): string {
  return full ? t(vin, 17) : `ends in ${t(vin, 17).slice(-4)} (the rest is not shown; ${how} prints it)`;
}

export function formatHealth(h: HealthResult, warnBelowVolts: number | undefined, fullVin = false, how = "fullVin: true"): string {
  const out: string[] = [];
  const warning = portVoltsWarning(h.volts, warnBelowVolts);
  if (warning !== null) out.push(warning);
  const protocol = h.protocol === null ? "not one this bridge reads" : (PROTOCOLS[h.protocol] ?? t(h.protocol, 20));
  out.push(`OBD reader ${t(h.reader, 200)}: ${t(h.elm) || "no ATI answer"}; protocol ${protocol} (ATDPN ${t(h.dpn, 10) || "no answer"}).`);
  out.push(h.volts === null ? `Voltage: not read (${PORT_VOLTS_SOURCE}).` : `Voltage: ${num(h.volts)} V (${PORT_VOLTS_SOURCE}).`);
  out.push(h.sources.length === 0 ? "Modules answering 0100: none." : `Modules answering 0100: ${h.sources.map((s) => t(s, 4)).join(", ")}.`);
  const known = h.supported.filter((s) => s.key !== null);
  const other = h.supported.filter((s) => s.key === null);
  if (h.supported.length === 0) out.push("Supported PIDs: none reported.");
  else {
    out.push(`Supported PIDs this bridge reads (${known.length}):`);
    for (const s of known) out.push(`  ${t(s.key ?? "", 20)} (${t(s.pid, 4)}): ${t(s.name ?? "", 80)}`);
    if (other.length > 0) out.push(`Also supported, not in this bridge's PID table: ${other.map((s) => t(s.pid, 4)).join(", ")}.`);
    if (READ_THOUGH_UNLISTED.some((pid) => !h.supported.some((s) => s.pid === pid))) out.push(UNLISTED_NOTE);
  }
  out.push(h.vin === null ? "VIN (09 02): no answer." : `VIN (09 02): ${vinText(h.vin, fullVin, how)}`);
  out.push(h.log.running ? `OBD log: running (${t(h.log.session ?? "", 120)}).` : "OBD log: none running.");
  out.push(UNPLUG_LINE);
  return out.join("\n");
}

function noData(status: string | undefined): string {
  if (status === undefined || status === "no_data") return "NO DATA";
  if (status === "timeout") return "NO DATA (no answer in time)";
  if (status === "reader_busy") return "NO DATA (not asked: the reader had not finished an earlier line)";
  if (status === "mismatch") return "NO DATA (the answer was not for this PID)";
  return `NO DATA (reader: ${t(status, 40).replace(/_/g, " ")})`;
}

function valueLine(v: ReadValue): string {
  return `${t(v.name)} (${t(v.key, 20)}, ${t(v.pid, 4)}): ${v.value === null ? noData(v.status) : withUnit(v.value, t(v.unit, 10), v.key)}`;
}

/** Said under fuel trims read together with a fuel system status of open loop. */
function openLoopNote(values: ReadValue[]): string[] {
  const status = values.find((v) => v.key === "fuel_status")?.value ?? null;
  if (status === null || !isOpenLoop(status) || !values.some((v) => TRIM_KEYS.has(v.key) && v.value !== null)) return [];
  return [`These fuel trims were read in open loop (${fuelStatusText(status)}): the engine is not correcting by its O2 sensors then, so they say little about the mixture.`];
}

export function formatRead(r: ReadResult, warnBelowVolts: number | undefined): string {
  const warning = portVoltsWarning(r.volts ?? null, warnBelowVolts);
  return [...(warning === null ? [] : [warning]), "OBD current data (service 01):", ...r.values.map(valueLine), ...openLoopNote(r.values)].join("\n");
}

function codesBySource(list: { source: string; codes: string[] }[]): string {
  const withCodes = list.filter((x) => x.codes.length > 0);
  if (withCodes.length === 0) return "none";
  return withCodes.map((x) => `${x.codes.map((c) => t(c, 8)).join(", ")} (module ${t(x.source, 4)})`).join("; ");
}

const storedCodes = (n: number) => `${n} stored code${n === 1 ? "" : "s"}`;

export function formatDtcs(d: DtcResult, warnBelowVolts: number | undefined): string {
  const out: string[] = [];
  const warning = portVoltsWarning(d.volts ?? null, warnBelowVolts);
  if (warning !== null) out.push(warning);
  if (d.mil === null) out.push("MIL (check engine light): not read (no answer to 01 01).");
  else out.push(`MIL (check engine light): ${d.mil ? "on" : "off"}; ${storedCodes(d.count ?? 0)} (01 01).`);
  for (const m of d.modules ?? []) out.push(`  module ${t(m.source, 4)}: ${m.mil ? "on" : "off"}, ${storedCodes(m.count)}`);
  out.push(`Stored codes (03): ${codesBySource(d.stored)}`);
  out.push(`Pending codes (07): ${codesBySource(d.pending)}`);
  if (d.freezeFrame.dtc === null) out.push("Freeze frame (02, frame 00): none stored.");
  else {
    const of = d.freezeFrame.source === undefined ? "" : ` of module ${t(d.freezeFrame.source, 4)}`;
    out.push(`Freeze frame (02, frame 00)${of}, stored with ${t(d.freezeFrame.dtc, 8)}:`);
    if (d.freezeFrame.values.length === 0) out.push("  no values answered");
    for (const v of d.freezeFrame.values) out.push(`  ${valueLine(v)}`);
    for (const note of openLoopNote(d.freezeFrame.values)) out.push(`  ${note}`);
    if (d.freezeFrame.incomplete === true) out.push("  the reader stopped answering, so the rest of the freeze frame was not asked");
  }
  return out.join("\n");
}

/** Only an address of this form is printed: the recorder's own listener, never text it did not build. */
const DASHBOARD_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/;

/** The live page's line, or nothing when the result has no address (or one not of the listener's form). */
function liveLine(url: string | undefined): string[] {
  if (url === undefined || !DASHBOARD_URL.test(url)) return [];
  return [`Live page, on this Mac only (for a passenger or a parked car, not for the driver to watch): ${url}`];
}

export function formatLogStart(r: LogStartResult, engineOffStopMin: number): string {
  const out = [
    `OBD log started: ${t(r.session, 120)}`,
    `Preset ${t(r.preset, 20)}, label ${t(r.label, 40)}${r.maxMinutes === undefined ? "" : `, stops after ${r.maxMinutes} min`}.`,
    "PIDs, with their weight and estimated rate:",
  ];
  for (const p of r.pids) {
    const rate = r.estimatedRatePerSec[p.key];
    out.push(`  ${t(p.key, 20)} (${t(p.pid, 4)}) ${t(p.name)}: weight ${p.weight}, about ${rate === undefined ? "?" : num(rate)} a second`);
  }
  out.push(`Voltage at the OBD port (ATRV) every ${r.voltageEverySec} s.`);
  out.push("The rates are estimates from 5 requests a second until the reader's real rate is measured.");
  out.push(`The log ends with obd_log_stop${r.maxMinutes === undefined ? "" : ", at its time limit,"} or by itself after ${engineOffStopMin} minutes with the engine off.`);
  out.push(...liveLine(r.dashboardUrl));
  return out.join("\n");
}

function sessionLine(s: LogStatusResult): string {
  const started = s.startedAt === undefined ? "" : `, started ${storedTime(s.startedAt)}`;
  return `${t(s.session ?? "", 120)} (preset ${t(s.preset ?? "", 20)}, label ${t(s.label ?? "", 40)})${started}`;
}

export function formatLogStatus(s: LogStatusResult | null): string {
  if (s === null) return "No OBD log is running (the OBD recorder is not running).";
  if (s.session === undefined) return "No OBD log is running, and none has run since the OBD recorder started.";
  const counts = `Samples: ${s.samples}, gaps: ${s.gaps}.`;
  if (!s.running) {
    return [
      "No OBD log is running.",
      `The last one: ${sessionLine(s)}, ran ${duration(s.elapsedMs ?? 0)}; it ended: ${t(s.endReason ?? "reason not recorded", 80)}.`,
      counts,
      ...liveLine(s.dashboardUrl),
    ].join("\n");
  }
  const elapsed = s.elapsedMs ?? 0;
  const limit =
    s.maxMinutes === undefined ? "." : ` of ${s.maxMinutes} min; it stops by itself in ${duration(Math.max(0, s.maxMinutes * 60_000 - elapsed))}, so do not stop it before that unless the user asks.`;
  const out = [`OBD log running: ${sessionLine(s)}, ${duration(elapsed)} so far${limit}`, counts];
  for (const p of s.pids) {
    const last = p.last === undefined ? "no value yet" : `last ${withUnit(p.last.v, t(p.unit, 10), p.key)}${p.last.src === undefined ? "" : ` (module ${t(p.last.src, 4)})`} at ${storedTime(p.last.t)}`;
    out.push(`  ${t(p.key, 20)} (${t(p.pid, 4)}) ${t(p.name)}: ${num(p.ratePerSec)} a second, ${last}`);
  }
  out.push(...liveLine(s.dashboardUrl));
  return out.join("\n");
}

/** ` at 1 min 52 s of 4 min` for a log that was stopped before its time limit. */
function cutShort(r: LogStopResult): string {
  if (r.maxMinutes === undefined || r.elapsedMs === undefined || r.elapsedMs >= r.maxMinutes * 60_000) return "";
  return ` at ${duration(r.elapsedMs)} of ${r.maxMinutes} min`;
}

/** `r` null: no recorder was running, so nothing was stopped. Every answer ends with STOP_UNPLUG_LINE: the reader may still be in the port. */
export function formatLogStop(r: LogStopResult | null): string {
  if (r === null) return `No OBD log was running (the OBD recorder is not running), so nothing was stopped.\n\n${STOP_UNPLUG_LINE}`;
  if (r.stopped) {
    const head = `OBD log stopped: ${t(r.session ?? "", 120)} (${t(r.endReason ?? "stopped", 80)}${cutShort(r)}).`;
    const waiting = r.starting === true ? ["A new OBD log was waiting to start after it: that one was stopped before it recorded anything."] : [];
    return [head, ...waiting, ...(r.summary === undefined || r.summary === "" ? [] : [r.summary]), STOP_UNPLUG_LINE].join("\n\n");
  }
  if (r.starting === true) return `The OBD log was still starting (the reader was being opened), so it was stopped before it recorded anything.\n\n${STOP_UNPLUG_LINE}`;
  const out = "No OBD log was running, so nothing was stopped.";
  if (r.session === undefined || r.summary === undefined) return `${out}\n\n${STOP_UNPLUG_LINE}`;
  return `${out}\n\nThe last log, ${t(r.session, 120)}, had already ended (${t(r.endReason ?? "reason not recorded", 80)}). Its summary:\n\n${r.summary}\n\n${STOP_UNPLUG_LINE}`;
}

/**
 * The session list. `running` is the session the recorder says is recording; `known` false when
 * the recorder could not be asked (a log without an end line may then still be recording).
 */
export function formatLogList(all: SessionListing[], limit: number, dir: string, running: string | null, known: boolean): string {
  if (all.length === 0) return `No OBD logs yet (${t(dir, 200)}).`;
  const shown = all.slice(0, limit);
  const out = [`OBD logs in ${t(dir, 200)}, newest first (${shown.length} of ${all.length}):`];
  for (const s of shown) {
    let state: string;
    if (s.name === running) state = "recording now";
    else if (s.ended) state = "ended";
    else if (!known) state = "no end line: it may still be recording (the OBD recorder could not be asked)";
    else state = "ended without an end line (the recorder stopped before it could write one)";
    const started = s.started === "" ? "start unknown" : `started ${storedTime(s.started)}`;
    out.push(`- ${t(s.name, 120)}: label ${t(s.label, 40)}, preset ${t(s.preset, 20)}, ${started}, ${duration(s.lengthSec * 1000)}, ${bytes(s.bytes)}, ${state}`);
  }
  if (all.length > shown.length) out.push(`${all.length - shown.length} older; ask with a larger limit.`);
  return out.join("\n");
}
