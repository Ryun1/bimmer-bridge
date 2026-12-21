// A cut copy of part of this file is watch/server/src/config.ts (docs/development.md): a change to the shared part is made in both.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PINNED_ENGINE_PATH } from "./enginePin.js";
import { cleanText } from "./errors.js";
import { BLE_SERVICE, isBleName } from "./obd/bleRules.js";
import type { PolicyGuard } from "./policy.js";
import { vmSettingRefusal } from "./removed.js";
import type { TrendCode } from "./trend.js";

/** config.local.json at the repo root (git-ignored): two levels above both src/ and dist/. */
export const DEFAULT_LOCAL_CONFIG_PATH = fileURLToPath(new URL("../../config.local.json", import.meta.url));

/**
 * Keys config.local.json may set. Keys starting with "_" are comments and ignored. vmName, vmMac
 * and agentPort are the watch server's (watch/server/) and watch/deploy/serve.py's: this server knows them and
 * does not read them, so they are passed over without a word. `backend` is read only to refuse "vm".
 */
const LOCAL_KEYS = [
  "vmName",
  "vmMac",
  "agentPort",
  "voltageSources",
  "odometerOffsets",
  "battery",
  "expectedSilent",
  "pinNotes",
  "capturesDir",
  "expectedModules",
  "preflight",
  "preflightExceptions",
  "trend",
  "moduleLabels",
  "optionChecks",
  "backend",
  "ediabasdPath",
  "ediabasdConfig",
  "vehicleOrder",
  "obdReader",
] as const;

/** Keys an older config.local.json may still hold: each is a warning that says why, and is ignored. */
export const RETIRED_KEYS: Readonly<Record<string, string>> = {
  dotnetRoot: "the engine is the Zig ediabasd, which needs no .NET runtime",
  describeEnginePath: "the one engine (ediabasdPath) answers every request",
};

/** ediabasd's Zig build in this repo, the one binary scripts/update-mac.sh pins (enginePin.ts). */
export const DEFAULT_EDIABASD_PATH = PINNED_ENGINE_PATH;

/** One extra voltage reading for ediabas_vehicle_status (config.local.json `voltageSources`). */
export interface VoltageSource {
  ecu: string;
  job: string;
}

/** The most voltage sources: with the four fixed readings they fill one /ediabas/jobs batch (20). */
export const VOLTAGE_SOURCES_MAX = 16;

/** Limits for the new config.local.json keys. */
export const ODOMETER_OFFSET_MAX_KM = 1_000_000;
export const EXPECTED_SILENT_MAX = 20;
export const PIN_NOTES_MAX = 50;
export const NOTE_MAX_CHARS = 120;
export const EXPECTED_MODULES_MAX_NAMES = 80;
export const EXPECTED_MODULES_MAX_OPTIONS = 100;
export const PREFLIGHT_EXCEPTIONS_MAX = 50;
/** At most this many watched codes (columns) in ediabas_trend. */
export const TREND_CODES_MAX = 8;
export const TREND_LABEL_MAX = 20;
/** At most this many module labels (config.local.json `moduleLabels`). */
export const MODULE_LABELS_MAX = 80;
/** At most this many option checks (config.local.json `optionChecks`). */
export const OPTION_CHECKS_MAX = 20;

/** An option code the owner wants checked against the vehicle order (fa.trc); the label is the owner's. */
export interface OptionCheck {
  /** Upper-cased, 3 characters. */
  code: string;
  label: string;
}

/** Where the vehicle order comes from (config.local.json `vehicleOrder`). */
export interface VehicleOrderSettings {
  /** A copy of NCS Expert's fa.trc on this Mac, absolute after ~/ expansion. */
  file?: string;
  /** The module whose C_FA_LESEN read is decoded and kept (e.g. CAS), upper-case; no default. */
  ecu?: string;
}

/**
 * The Bluetooth OBD-II reader (config.local.json `obdReader`): the obd_* tools are there only when it is set.
 * `protocol` is an ELM327 protocol number to use instead of the reader's own search: 3 ISO 9141-2,
 * 4 ISO 14230-4 slow init, 5 ISO 14230-4 fast init. `dashboard` (default true) and `dashboardPort`
 * (1024 to 65535) are the recorder's live page (docs/tools.md, the OBD recorder): false keeps the
 * recorder on its Unix socket alone; the port is the one to try first, else a free one.
 */
export type ObdReaderSettings =
  /** A Bluetooth serial (SPP) ELM327; `path` is its serial device, absolute after ~/ expansion, e.g. /dev/cu.OBDII. */
  | { kind: "spp"; path: string; protocol?: "3" | "4" | "5"; dashboard?: boolean; dashboardPort?: number }
  /**
   * A Bluetooth LE ELM327, reached through the obd-ble helper (macOS only): `name` is the advertised
   * device name it must match (trimmed, 1..40 characters), `service` its GATT service, upper-case
   * (4 or 8 hex digits or a 36-character UUID; default FFF0).
   */
  | { kind: "ble"; name: string; service: string; protocol?: "3" | "4" | "5"; dashboard?: boolean; dashboardPort?: number };

/** The obd-ble helper this repo builds (obd-ble/out/obd-ble); OBD_BLE_PATH names another. */
export const DEFAULT_OBD_BLE_PATH = fileURLToPath(new URL("../../obd-ble/out/obd-ble", import.meta.url));

/** What the pre-flight telegram check does with a job it finds would latch the agent's gate. */
export type PreflightMode = "enforce" | "warn";

/** A job the pre-flight would block that runs anyway (config.local.json `preflightExceptions`). */
export interface PreflightException {
  /** Upper-cased "ECU:JOB". */
  job: string;
  reason: string;
}

/** Odometer correction for one SGBD (config.local.json `odometerOffsets`). */
export interface OdometerOffset {
  km: number;
  note?: string;
}

/** Battery thresholds (config.local.json `battery`). */
export interface BatterySettings {
  warnBelowVolts?: number;
  ignitionOnAmps?: number;
  sweepStopBelowVolts?: number;
}

/** Modules the car should have (config.local.json `expectedModules`), names upper-cased. */
export interface ExpectedModules {
  always: string[];
  byOption: Record<string, string[]>;
  note?: string;
}

/** An ECU that is expected to give no answer, and why (config.local.json `expectedSilent`). */
export interface ExpectedSilent {
  ecu: string;
  reason: string;
}

/** All runtime configuration, read once from the environment. */
export interface Config {
  /** Absolute path of the Mac-side audit log. */
  auditLogPath: string;
  /** Absolute path of the previous-read store (the last car read of each history job): EDIABAS_HISTORY_FILE, else the default folder's. */
  historyPath: string;
  /** Absolute path of the data directory (snapshots, sessions, captures): EDIABAS_DATA_DIR, else the default folder. */
  dataDir: string;
  /** Where captures are stored: config.local.json `capturesDir`, else `<dataDir>/captures`. */
  capturesDir: string;
  /**
   * True when the engine's reads would go to the owner's own store, so a replay build is refused
   * (server.ts REPLAY_OWNER_STORE): EDIABAS_DATA_DIR or EDIABAS_HISTORY_FILE is not set,
   * config.local.json's capturesDir is outside EDIABAS_DATA_DIR (where ediabas_session_report and ediabas_trend save),
   * or EDIABAS_AUDIT_LOG is not set (each call's audit line would go to the owner's audit log).
   */
  ownerStore: boolean;
  /** Odometer corrections by upper-cased SGBD name (config.local.json only). */
  odometerOffsets: Record<string, OdometerOffset>;
  /** Battery thresholds (config.local.json only). */
  battery: BatterySettings;
  /** ECUs expected to be silent, ECU names upper-cased (config.local.json only). */
  expectedSilent: ExpectedSilent[];
  /** Modules the car should have, by option code (config.local.json only). */
  expectedModules: ExpectedModules | undefined;
  /** One-line notes by upper-cased `ECU:JOB` (config.local.json only). */
  pinNotes: Record<string, string>;
  /** Extra voltage readings ediabas_vehicle_status runs, in order (config.local.json only). */
  voltageSources: VoltageSource[];
  /**
   * Set when a setting asks for the VM backend (vmSettingRefusal), when EDIABAS_BACKEND or
   * config.local.json backend is not native, or when an engine path (ediabasdPath, ediabasdConfig)
   * is not absolute: no engine starts, and bridge_health and every ediabas_* tool report it.
   */
  backendError: string | undefined;
  /** The ediabasd executable (EDIABASD_PATH, else config.local.json, else this repo's Zig build). */
  ediabasdPath: string;
  /**
   * Passed to ediabasd as --config, and named in the unlatch command: ediabasdConfig, else the
   * engines' own default (defaultEngineConfigPath). Undefined only with no absolute XDG_CONFIG_HOME
   * or home (the engine then reports that itself), or when ediabasdConfig is not absolute.
   */
  ediabasdConfig: string | undefined;
  /** Pre-flight telegram check: "enforce" refuses a job that would latch the gate, "warn" runs it with a warning (config.local.json only). */
  preflight: PreflightMode;
  /** Jobs the pre-flight would block that run anyway, each with why (config.local.json only). */
  preflightExceptions: PreflightException[];
  /** Codes ediabas_trend shows a column for, ECU and hex code upper-cased (config.local.json trend.codes only). */
  trendCodes: TrendCode[];
  /** Hand-kept labels (e.g. the part number on the sticker) by upper-cased ECU; ediabas_census prints them beside the ident, never compares them (config.local.json only). */
  moduleLabels: Record<string, string>;
  /** How messages name the settings file: its path when EDIABAS_LOCAL_CONFIG named it (an installed bridge's bridge.json), else config.local.json. */
  settingsName: string;
  /** Options ediabas_module_check answers from fa.trc, as the owner named them (config.local.json only). */
  optionChecks: OptionCheck[];
  /** Where the vehicle order comes from (config.local.json only); undefined when nothing is set. */
  vehicleOrder: VehicleOrderSettings | undefined;
  /** The Bluetooth OBD-II reader (config.local.json only); absent when not set, and then no obd_* tool is registered. */
  obdReader?: ObdReaderSettings;
  /** The obd-ble helper a `ble` reader is reached through: OBD_BLE_PATH when set (~/ expanded; a relative one is ignored with a warning), else DEFAULT_OBD_BLE_PATH. */
  obdBleHelperPath: string;
}

type Env = Record<string, string | undefined>;

function nonEmpty(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

/** True for a path that does not depend on the working directory or PATH: absolute, ~ or ~/…. */
function isAbsoluteOrHome(p: string): boolean {
  return p.startsWith("/") || p === "~" || p.startsWith("~/");
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

interface LocalConfig {
  voltageSources?: VoltageSource[];
  backend?: string;
  ediabasdPath?: string;
  ediabasdConfig?: string;
  odometerOffsets?: Record<string, OdometerOffset>;
  battery?: BatterySettings;
  expectedSilent?: ExpectedSilent[];
  pinNotes?: Record<string, string>;
  capturesDir?: string;
  expectedModules?: ExpectedModules;
  preflight?: PreflightMode;
  preflightExceptions?: PreflightException[];
  trendCodes?: TrendCode[];
  moduleLabels?: Record<string, string>;
  optionChecks?: OptionCheck[];
  /** As written: `file` is not yet ~/-expanded (loadConfig does that). */
  vehicleOrder?: VehicleOrderSettings;
  /** As written: `path` is not yet ~/-expanded (loadConfig does that). */
  obdReader?: ObdReaderSettings;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A trimmed string of 1..NOTE_MAX_CHARS characters, else undefined. */
function shortText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length >= 1 && t.length <= NOTE_MAX_CHARS ? t : undefined;
}

function readOdometerOffsets(path: string, value: unknown, warnings: string[]): Record<string, OdometerOffset> {
  if (!isPlainObject(value)) {
    warnings.push(`${path}: odometerOffsets must be an object of SGBD name to {"km", "note"}; it is ignored.`);
    return {};
  }
  const out: Record<string, OdometerOffset> = {};
  for (const [name, entry] of Object.entries(value)) {
    const ok =
      name.trim() !== "" &&
      isPlainObject(entry) &&
      Object.keys(entry).every((k) => k === "km" || k === "note") &&
      typeof entry.km === "number" &&
      Number.isInteger(entry.km) &&
      Math.abs(entry.km) <= ODOMETER_OFFSET_MAX_KM &&
      (entry.note === undefined || typeof entry.note === "string");
    if (!ok) {
      warnings.push(`${path}: odometerOffsets["${name}"] must be {"km": whole number, |km| at most ${ODOMETER_OFFSET_MAX_KM}, "note": optional text}; it is ignored.`);
      continue;
    }
    const e = entry as { km: number; note?: string };
    const note = e.note?.trim();
    out[name.trim().toUpperCase()] = note ? { km: e.km, note } : { km: e.km };
  }
  return out;
}

function readBattery(path: string, value: unknown, warnings: string[]): BatterySettings {
  if (!isPlainObject(value)) {
    warnings.push(`${path}: battery must be an object with warnBelowVolts, ignitionOnAmps and/or sweepStopBelowVolts; it is ignored.`);
    return {};
  }
  const out: BatterySettings = {};
  const ranges = { warnBelowVolts: [10, 14], ignitionOnAmps: [0.1, 100], sweepStopBelowVolts: [10, 14] } as const;
  for (const [k, v] of Object.entries(value)) {
    if (k !== "warnBelowVolts" && k !== "ignitionOnAmps" && k !== "sweepStopBelowVolts") {
      warnings.push(`${path}: battery.${k} is not a known setting (warnBelowVolts, ignitionOnAmps, sweepStopBelowVolts); it is ignored.`);
      continue;
    }
    const [lo, hi] = ranges[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
    else warnings.push(`${path}: battery.${k} must be a number from ${lo} to ${hi}; it is ignored.`);
  }
  return out;
}

function readExpectedSilent(path: string, value: unknown, warnings: string[]): ExpectedSilent[] {
  if (!Array.isArray(value) || value.length > EXPECTED_SILENT_MAX) {
    warnings.push(`${path}: expectedSilent must be an array of at most ${EXPECTED_SILENT_MAX} {"ecu", "reason"} entries; it is ignored.`);
    return [];
  }
  const out: ExpectedSilent[] = [];
  value.forEach((entry: unknown, i) => {
    const ecu = isPlainObject(entry) && typeof entry.ecu === "string" ? entry.ecu.trim() : "";
    const reason = isPlainObject(entry) ? shortText(entry.reason) : undefined;
    if (isPlainObject(entry) && Object.keys(entry).every((k) => k === "ecu" || k === "reason") && ecu !== "" && reason !== undefined) {
      out.push({ ecu: ecu.toUpperCase(), reason });
    } else {
      warnings.push(`${path}: expectedSilent[${i}] must be an object with only a non-empty "ecu" and a "reason" of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
    }
  });
  return out;
}

function readModuleNames(where: string, value: unknown, path: string, warnings: string[]): string[] | undefined {
  if (!Array.isArray(value)) {
    warnings.push(`${path}: ${where} must be an array of module names; it is ignored.`);
    return undefined;
  }
  const out: string[] = [];
  value.forEach((n: unknown, i) => {
    const t = typeof n === "string" ? n.trim() : "";
    if (t !== "") out.push(t.toUpperCase());
    else warnings.push(`${path}: ${where}[${i}] must be a non-empty module name; it is ignored.`);
  });
  return out;
}

function readExpectedModules(path: string, value: unknown, warnings: string[]): ExpectedModules | undefined {
  const usage = `expectedModules must be an object with "always" (module names), "byOption" (option code to module names, at most ${EXPECTED_MODULES_MAX_OPTIONS}) and "note", at most ${EXPECTED_MODULES_MAX_NAMES} names in all`;
  if (!isPlainObject(value) || !Object.keys(value).every((k) => k === "always" || k === "byOption" || k === "note")) {
    warnings.push(`${path}: ${usage}; it is ignored.`);
    return undefined;
  }
  if (value.byOption !== undefined && !isPlainObject(value.byOption)) {
    warnings.push(`${path}: expectedModules.byOption must be an object of option code to module names; expectedModules is ignored.`);
    return undefined;
  }
  const optionEntries = Object.entries(value.byOption ?? {});
  if (optionEntries.length > EXPECTED_MODULES_MAX_OPTIONS) {
    warnings.push(`${path}: ${usage}; it is ignored.`);
    return undefined;
  }
  const always = value.always === undefined ? [] : readModuleNames("expectedModules.always", value.always, path, warnings);
  if (always === undefined) return undefined;
  const byOption: Record<string, string[]> = {};
  for (const [key, names] of optionEntries) {
    const code = key.trim().toUpperCase();
    if (!/^[0-9A-Z]{3}$/.test(code)) {
      warnings.push(`${path}: expectedModules.byOption["${key}"] is not a three-character option code (digits and letters); it is ignored.`);
      continue;
    }
    const list = readModuleNames(`expectedModules.byOption["${key}"]`, names, path, warnings);
    if (list === undefined) return undefined;
    byOption[code] = [...(byOption[code] ?? []), ...list];
  }
  const total = always.length + Object.values(byOption).reduce((n, l) => n + l.length, 0);
  if (total > EXPECTED_MODULES_MAX_NAMES) {
    warnings.push(`${path}: ${usage}; it is ignored.`);
    return undefined;
  }
  const out: ExpectedModules = { always, byOption };
  if (value.note !== undefined) {
    const note = shortText(value.note);
    if (note !== undefined) out.note = note;
    else warnings.push(`${path}: expectedModules.note must be text of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
  }
  return out.always.length === 0 && Object.keys(out.byOption).length === 0 && out.note === undefined ? undefined : out;
}

function readPinNotes(path: string, value: unknown, warnings: string[]): Record<string, string> {
  if (!isPlainObject(value) || Object.keys(value).length > PIN_NOTES_MAX) {
    warnings.push(`${path}: pinNotes must be an object of at most ${PIN_NOTES_MAX} "ECU:JOB" notes; it is ignored.`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    const k = key.trim().toUpperCase();
    const note = shortText(v);
    if (/^[^:\s]+:[^:\s]+$/.test(k) && note !== undefined) out[k] = note;
    else warnings.push(`${path}: pinNotes["${key}"] must be an "ECU:JOB" key with text of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
  }
  return out;
}

function readModuleLabels(path: string, value: unknown, warnings: string[]): Record<string, string> {
  if (!isPlainObject(value) || Object.keys(value).length > MODULE_LABELS_MAX) {
    warnings.push(`${path}: moduleLabels must be an object of at most ${MODULE_LABELS_MAX} ECU names to text; it is ignored.`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    const k = key.trim().toUpperCase();
    const label = shortText(v);
    if (/^[^:\s]+$/.test(k) && label !== undefined) out[k] = label;
    else warnings.push(`${path}: moduleLabels["${key}"] must be an ECU name with text of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
  }
  return out;
}

function readOptionChecks(path: string, value: unknown, warnings: string[]): OptionCheck[] {
  if (!Array.isArray(value) || value.length > OPTION_CHECKS_MAX) {
    warnings.push(`${path}: optionChecks must be an array of at most ${OPTION_CHECKS_MAX} {"code", "label"} entries; it is ignored.`);
    return [];
  }
  const out: OptionCheck[] = [];
  value.forEach((entry: unknown, i) => {
    const code = isPlainObject(entry) && typeof entry.code === "string" ? entry.code.trim().toUpperCase() : "";
    const label = isPlainObject(entry) ? shortText(entry.label) : undefined;
    if (isPlainObject(entry) && Object.keys(entry).every((k) => k === "code" || k === "label") && /^[0-9A-Z]{3}$/.test(code) && label !== undefined) {
      out.push({ code, label });
    } else {
      warnings.push(`${path}: optionChecks[${i}] must be an object with only a "code" of 3 letters or digits and a "label" of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
    }
  });
  return out;
}

const VEHICLE_ORDER_KEYS = ["file", "ecu"] as const;

function readVehicleOrderSettings(path: string, value: unknown, warnings: string[]): VehicleOrderSettings | undefined {
  if (!isPlainObject(value)) {
    warnings.push(`${path}: vehicleOrder must be an object such as {"file": "~/car/fa.trc"}; it is ignored.`);
    return undefined;
  }
  const out: VehicleOrderSettings = {};
  for (const [key, v] of Object.entries(value)) {
    if (!(VEHICLE_ORDER_KEYS as readonly string[]).includes(key)) {
      warnings.push(`${path}: vehicleOrder.${cleanText(key, 40)} is not a known key; it is ignored (known: ${VEHICLE_ORDER_KEYS.join(", ")}).`);
      continue;
    }
    const text = typeof v === "string" ? v.trim() : "";
    if (key === "ecu") {
      // The job policy's name pattern; config cannot load the policy, so it is written out here.
      if (!/^[A-Za-z0-9_]{1,64}$/.test(text)) {
        warnings.push(`${path}: vehicleOrder.ecu must be an SGBD name of 1 to 64 letters, digits or _, e.g. "CAS"; it is ignored.`);
        continue;
      }
      out.ecu = text.toUpperCase();
      continue;
    }
    if (!isAbsoluteOrHome(text)) {
      warnings.push(`${path}: vehicleOrder.file must be an absolute path or start with ~/; it is ignored.`);
      continue;
    }
    out.file = text;
  }
  return out.file === undefined && out.ecu === undefined ? undefined : out;
}

function readPreflightExceptions(path: string, value: unknown, warnings: string[]): PreflightException[] {
  if (!Array.isArray(value) || value.length > PREFLIGHT_EXCEPTIONS_MAX) {
    warnings.push(`${path}: preflightExceptions must be an array of at most ${PREFLIGHT_EXCEPTIONS_MAX} {"job": "ECU:JOB", "reason"} entries; it is ignored.`);
    return [];
  }
  const out: PreflightException[] = [];
  value.forEach((entry: unknown, i) => {
    const job = isPlainObject(entry) && typeof entry.job === "string" ? entry.job.trim().toUpperCase() : "";
    const reason = isPlainObject(entry) ? shortText(entry.reason) : undefined;
    if (isPlainObject(entry) && Object.keys(entry).every((k) => k === "job" || k === "reason") && /^[^:\s]+:[^:\s]+$/.test(job) && reason !== undefined) {
      out.push({ job, reason });
    } else {
      warnings.push(`${path}: preflightExceptions[${i}] must be an object with only a "job" of the form "ECU:JOB" and a "reason" of 1 to ${NOTE_MAX_CHARS} characters; it is ignored.`);
    }
  });
  return out;
}

function readTrend(path: string, value: unknown, warnings: string[]): TrendCode[] {
  const codes = isPlainObject(value) ? value.codes : undefined;
  if (!isPlainObject(value) || !Object.keys(value).every((k) => k === "codes") || !Array.isArray(codes) || codes.length > TREND_CODES_MAX) {
    warnings.push(`${path}: trend must be an object with "codes", a list of at most ${TREND_CODES_MAX} {"ecu", "code", "info", "label"} entries; it is ignored.`);
    return [];
  }
  const out: TrendCode[] = [];
  codes.forEach((entry: unknown, i) => {
    const e = isPlainObject(entry) ? entry : {};
    const ecu = typeof e.ecu === "string" ? e.ecu.trim().toUpperCase() : "";
    const code = typeof e.code === "string" ? e.code.trim().replace(/^0x/i, "").toUpperCase() : "";
    const label = typeof e.label === "string" ? e.label.trim() : "";
    const ok =
      isPlainObject(entry) &&
      Object.keys(e).every((k) => k === "ecu" || k === "code" || k === "info" || k === "label") &&
      ecu !== "" &&
      /^[0-9A-F]{1,6}$/.test(code) &&
      (e.info === undefined || typeof e.info === "boolean") &&
      label.length >= 1 &&
      label.length <= TREND_LABEL_MAX &&
      !/[|\r\n]/.test(label);
    if (ok) out.push(e.info === true ? { ecu, code, info: true, label } : { ecu, code, label });
    else
      warnings.push(
        `${path}: trend.codes[${i}] must be an object with only a non-empty "ecu", a hex "code" (1-6 digits), an optional true/false "info" and a "label" of 1 to ${TREND_LABEL_MAX} characters without |; it is ignored.`,
      );
  });
  return out;
}

function readVoltageSources(path: string, value: unknown, warnings: string[]): VoltageSource[] {
  if (!Array.isArray(value) || value.length > VOLTAGE_SOURCES_MAX) {
    warnings.push(`${path}: voltageSources must be an array of at most ${VOLTAGE_SOURCES_MAX} {"ecu", "job"} entries; it is ignored.`);
    return [];
  }
  const out: VoltageSource[] = [];
  value.forEach((entry: unknown, i) => {
    const e = entry as Record<string, unknown>;
    const ok =
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      Object.keys(e).every((k) => k === "ecu" || k === "job") &&
      typeof e.ecu === "string" &&
      e.ecu.trim() !== "" &&
      typeof e.job === "string" &&
      e.job.trim() !== "";
    if (ok) out.push({ ecu: (e.ecu as string).trim(), job: (e.job as string).trim() });
    else warnings.push(`${path}: voltageSources[${i}] must be an object with only a non-empty "ecu" and "job"; it is ignored.`);
  });
  return out;
}

/**
 * The voltageSources entries the job policy refuses, one message each. These are config errors:
 * ediabas_vehicle_status refuses while any is left. Empty when the policy did not load (that is
 * reported on its own, and every ediabas_* tool refuses then).
 */
export function voltageSourceErrors(sources: VoltageSource[], policy: PolicyGuard, settingsName = "config.local.json"): string[] {
  if (policy.error) return [];
  const out: string[] = [];
  sources.forEach((s, i) => {
    const v = policy.evaluate(s);
    if (!v.allowed) out.push(`${settingsName} voltageSources[${i}] (${cleanText(s.ecu, 80)} ${cleanText(s.job, 80)}) is refused by the job policy (rule ${v.rule}).`);
  });
  return out;
}

const OBD_READER_KEYS = ["kind", "path", "name", "service", "protocol", "dashboard", "dashboardPort"] as const;

const OBD_IGNORED = "obdReader is ignored, so there are no obd_* tools.";

function readObdReader(path: string, value: unknown, warnings: string[], platform: NodeJS.Platform): ObdReaderSettings | undefined {
  if (!isPlainObject(value)) {
    warnings.push(`${path}: obdReader must be an object such as {"kind": "spp", "path": "/dev/cu.OBDII"}; it is ignored.`);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!(OBD_READER_KEYS as readonly string[]).includes(key)) {
      warnings.push(`${path}: obdReader.${cleanText(key, 40)} is not a known key; it is ignored (known: ${OBD_READER_KEYS.join(", ")}).`);
    }
  }
  if (value.kind !== "spp" && value.kind !== "ble") {
    warnings.push(`${path}: obdReader.kind must be "spp" (a Bluetooth serial ELM327 reader) or "ble" (a Bluetooth LE one); ${OBD_IGNORED}`);
    return undefined;
  }
  // A key of the other kind is a mistake in what the reader is, not a key to pass over.
  const foreign = (value.kind === "spp" ? ["name", "service"] : ["path"]).find((k) => value[k] !== undefined);
  if (foreign !== undefined) {
    warnings.push(`${path}: obdReader.${foreign} is not used with kind "${value.kind}"; ${OBD_IGNORED}`);
    return undefined;
  }
  if (value.kind === "ble") {
    if (platform !== "darwin") {
      warnings.push(`${path}: obdReader.kind "ble" works only on macOS (the obd-ble helper is a Mac program); ${OBD_IGNORED}`);
      return undefined;
    }
    const name = typeof value.name === "string" ? value.name.trim() : "";
    if (!isBleName(name)) {
      warnings.push(`${path}: obdReader.name must be the reader's Bluetooth name, 1 to 40 characters with no control characters, e.g. "VEEPEAK"; ${OBD_IGNORED}`);
      return undefined;
    }
    const service = value.service === undefined ? "FFF0" : typeof value.service === "string" ? value.service.trim().toUpperCase() : "";
    if (!BLE_SERVICE.test(service)) {
      warnings.push(`${path}: obdReader.service must be the reader's GATT service, 4 or 8 hex digits or a UUID, e.g. "FFF0" (the default); ${OBD_IGNORED}`);
      return undefined;
    }
    const protocol = readObdProtocol(path, value.protocol, warnings);
    return { kind: "ble", name, service, ...(protocol === undefined ? {} : { protocol }), ...readObdDashboard(path, value, warnings) };
  }
  const device = typeof value.path === "string" ? value.path.trim() : "";
  if (!isAbsoluteOrHome(device) || device === "~") {
    warnings.push(`${path}: obdReader.path must be the reader's serial device, an absolute path or one starting with ~/, e.g. "/dev/cu.OBDII"; ${OBD_IGNORED}`);
    return undefined;
  }
  const protocol = readObdProtocol(path, value.protocol, warnings);
  return { kind: "spp", path: device, ...(protocol === undefined ? {} : { protocol }), ...readObdDashboard(path, value, warnings) };
}

/** obdReader.dashboard (a boolean) and dashboardPort (an integer, 1024 to 65535): a value that breaks its rule is dropped with a warning, as for protocol. */
function readObdDashboard(path: string, value: Record<string, unknown>, warnings: string[]): { dashboard?: boolean; dashboardPort?: number } {
  const out: { dashboard?: boolean; dashboardPort?: number } = {};
  if (value.dashboard !== undefined) {
    if (typeof value.dashboard === "boolean") out.dashboard = value.dashboard;
    else warnings.push(`${path}: obdReader.dashboard must be true or false; it is ignored (the live page is on).`);
  }
  if (value.dashboardPort !== undefined) {
    const p = value.dashboardPort;
    if (typeof p === "number" && Number.isInteger(p) && p >= 1024 && p <= 65535) out.dashboardPort = p;
    else warnings.push(`${path}: obdReader.dashboardPort must be a whole number from 1024 to 65535; it is ignored (the live page takes a free port).`);
  }
  return out;
}

/** obdReader.protocol: "3", "4" or "5"; anything else is dropped with a warning (the reader then searches). */
function readObdProtocol(path: string, value: unknown, warnings: string[]): "3" | "4" | "5" | undefined {
  if (value === undefined) return undefined;
  if (value === "3" || value === "4" || value === "5") return value;
  warnings.push(`${path}: obdReader.protocol must be "3", "4" or "5"; it is ignored (the reader searches for the protocol itself).`);
  return undefined;
}

/**
 * Read config.local.json. A missing file is normal (empty result); anything wrong with it is a
 * warning, never a crash, and only the valid keys are used.
 */
export function readLocalConfig(path: string, warnings: string[], platform: NodeJS.Platform = process.platform): LocalConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(`${path} could not be read (${(e as Error).message}); it is ignored.`);
    }
    return {};
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    warnings.push(`${path} is not valid JSON (${(e as Error).message}); it is ignored.`);
    return {};
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    warnings.push(`${path} must hold one JSON object; it is ignored.`);
    return {};
  }
  const out: LocalConfig = {};
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    if (key.startsWith("_")) continue;
    // Own keys only: "constructor" or "toString" is an unknown key, not a retired one.
    const retired = Object.hasOwn(RETIRED_KEYS, key) ? RETIRED_KEYS[key] : undefined;
    if (retired !== undefined) {
      warnings.push(`${path}: ${key} is no longer used: ${retired}. Remove the key.`);
      continue;
    }
    if (!(LOCAL_KEYS as readonly string[]).includes(key)) {
      warnings.push(`${path}: unknown key "${key}" is ignored (known keys: ${LOCAL_KEYS.join(", ")}).`);
      continue;
    }
    // The watch server's keys: known, and not read (LOCAL_KEYS).
    if (key === "vmName" || key === "vmMac" || key === "agentPort") continue;
    if (key === "voltageSources") {
      out.voltageSources = readVoltageSources(path, value, warnings);
      continue;
    }
    if (key === "odometerOffsets") {
      out.odometerOffsets = readOdometerOffsets(path, value, warnings);
      continue;
    }
    if (key === "battery") {
      out.battery = readBattery(path, value, warnings);
      continue;
    }
    if (key === "expectedSilent") {
      out.expectedSilent = readExpectedSilent(path, value, warnings);
      continue;
    }
    if (key === "expectedModules") {
      const em = readExpectedModules(path, value, warnings);
      if (em !== undefined) out.expectedModules = em;
      continue;
    }
    if (key === "preflight") {
      if (value === "enforce" || value === "warn") out.preflight = value;
      else warnings.push(`${path}: preflight must be "enforce" or "warn"; it is ignored.`);
      continue;
    }
    if (key === "preflightExceptions") {
      out.preflightExceptions = readPreflightExceptions(path, value, warnings);
      continue;
    }
    if (key === "trend") {
      out.trendCodes = readTrend(path, value, warnings);
      continue;
    }
    if (key === "pinNotes") {
      out.pinNotes = readPinNotes(path, value, warnings);
      continue;
    }
    if (key === "optionChecks") {
      out.optionChecks = readOptionChecks(path, value, warnings);
      continue;
    }
    if (key === "moduleLabels") {
      out.moduleLabels = readModuleLabels(path, value, warnings);
      continue;
    }
    if (key === "vehicleOrder") {
      const vo = readVehicleOrderSettings(path, value, warnings);
      if (vo !== undefined) out.vehicleOrder = vo;
      continue;
    }
    if (key === "obdReader") {
      const r = readObdReader(path, value, warnings, platform);
      if (r !== undefined) out.obdReader = r;
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (key === "capturesDir" && text && !isAbsoluteOrHome(text)) {
      warnings.push(`${path}: capturesDir must be an absolute path or start with ~/; it is ignored.`);
      continue;
    }
    if (!text) {
      warnings.push(`${path}: ${key} must be a non-empty string; it is ignored.`);
      continue;
    }
    if (key === "capturesDir") out.capturesDir = text;
    else if (key === "backend") out.backend = text;
    else if (key === "ediabasdPath") out.ediabasdPath = text;
    else if (key === "ediabasdConfig") out.ediabasdConfig = text;
  }
  return out;
}

/** Where the defaults live: macOS's ~/Library folders, or the XDG folders Linux uses. */
export type PathStyle = "macos" | "xdg";

/** The path style of the host: XDG folders on Linux, ~/Library on macOS (and anything else). */
export function hostPathStyle(platform: NodeJS.Platform = process.platform): PathStyle {
  return platform === "linux" ? "xdg" : "macos";
}

/** Whether `path` is `dir` or under it, by the path's text (`..` resolved; a link is not followed). */
function isInside(path: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/**
 * The default audit-log folder and data folder for `paths`. An XDG variable counts only when it is
 * an absolute path (the engine's rule, ediabasd/src/config.zig): a relative or blank one would make
 * the store move with the working directory.
 */
function defaultFolders(paths: PathStyle, env: Env, home: string): { logDir: string; dataDir: string } {
  if (paths === "macos") {
    return {
      logDir: join(home, "Library", "Logs", "ediabas-bridge"),
      dataDir: join(home, "Library", "Application Support", "ediabas-bridge"),
    };
  }
  const xdg = (name: string, fallback: string): string => {
    const v = env[name];
    return v !== undefined && v.startsWith("/") ? v : join(home, fallback);
  };
  return {
    logDir: join(xdg("XDG_STATE_HOME", ".local/state"), "ediabas-bridge"),
    dataDir: join(xdg("XDG_DATA_HOME", ".local/share"), "ediabas-bridge"),
  };
}

/**
 * With a HOME that is empty or not absolute: the start-up error naming HOME and each setting
 * (`[name, path]`, a path undefined when not used) whose path is not absolute; else undefined.
 * The caller says what it did (index.ts: the server did not start).
 */
function homeFatal(home: string, settings: [string, string | undefined][]): string | undefined {
  if (isAbsolute(home)) return undefined;
  const names = settings.filter(([, p]) => p !== undefined && !isAbsolute(p)).map(([name]) => name);
  if (names.length === 0) return undefined;
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return (
    `HOME ${home === "" ? "is empty" : `is "${cleanText(home, 80)}"`}, not an absolute path, so the paths this server keeps its files at would be relative to the folder it was started in: ` +
    `set ${list} to absolute paths, or start it with HOME set.`
  );
}

/**
 * The engines' default config file (ediabasd/src/config.zig defaultPath):
 * $XDG_CONFIG_HOME/bimmer-bridge/config.json when XDG_CONFIG_HOME is an absolute path, else
 * <home>/.config/bimmer-bridge/config.json; undefined when neither is absolute.
 */
export function defaultEngineConfigPath(env: Env, home: string): string | undefined {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.startsWith("/")) return join(xdg, "bimmer-bridge", "config.json");
  return home.startsWith("/") ? join(home, ".config", "bimmer-bridge", "config.json") : undefined;
}

/**
 * The settings file to read: EDIABAS_LOCAL_CONFIG when it is set (an installed bridge's launcher sets
 * it to bridge.json under XDG_CONFIG_HOME or ~/.config; the tests use it too), else `fallback`. A
 * value that is not an absolute path is not read, since it would move with the working directory:
 * `problem` says so instead.
 */
export function localConfigFile(env: Record<string, string | undefined>, fallback: string): { path: string; problem?: undefined } | { path?: undefined; problem: string } {
  const named = nonEmpty(env.EDIABAS_LOCAL_CONFIG);
  if (named === undefined) return { path: fallback };
  if (isAbsolute(named)) return { path: named };
  return {
    problem: `EDIABAS_LOCAL_CONFIG is "${cleanText(named, 80)}"; it must be an absolute path, so no settings file was read and the native engine is not started. Fix it and restart the MCP server (restart Claude).`,
  };
}

/**
 * Build the configuration. Each setting comes from its environment variable, else from the
 * settings file (`localConfigPath`, or EDIABAS_LOCAL_CONFIG in its place: localConfigFile; none is
 * read when `localConfigPath` is undefined), else its default. `paths` picks
 * the default folders; it is "macos" unless the caller passes one (production callers pass
 * hostPathStyle()), so a test means the same on every host. `platform` decides whether a "ble"
 * obdReader can be used (macOS only); a test passes it.
 */
export function loadConfig(
  env: Env = process.env,
  home: string = homedir(),
  localConfigPath?: string,
  paths: PathStyle = "macos",
  platform: NodeJS.Platform = process.platform,
): { config: Config; warnings: string[]; fatal?: string } {
  const warnings: string[] = [];
  const defaults = defaultFolders(paths, env, home);
  const settingsFile = localConfigPath === undefined ? undefined : localConfigFile(env, localConfigPath);
  const settingsPath = settingsFile?.path;
  const local = settingsPath === undefined ? {} : readLocalConfig(settingsPath, warnings, platform);
  // How messages name the settings file: its path when EDIABAS_LOCAL_CONFIG named it (an installed
  // bridge's bridge.json), else config.local.json.
  const settingsName = settingsPath !== undefined && nonEmpty(env.EDIABAS_LOCAL_CONFIG) !== undefined ? settingsPath : "config.local.json";

  const auditLogPath = expandHome(
    nonEmpty(env.EDIABAS_AUDIT_LOG) ?? join(defaults.logDir, "audit.log"),
    home,
  );

  // The one backend is the engine on this machine. A setting that still asks for the VM backend is
  // refused, never ignored: falling through to the engine would open the cable here and write the
  // owner's store where the user expected the VM. "backend": "native" (or EDIABAS_BACKEND=native)
  // is accepted. A set agent URL meant the VM in the last release that had it, when no backend was
  // named, so it is refused too unless native is named; the watch server's other settings select
  // nothing and are passed over in silence (none of them reaches the engine: nativeClient.ts CHILD_ENV_KEYS).
  const envBackend = nonEmpty(env.EDIABAS_BACKEND);
  const backendText = envBackend ?? local.backend;
  let backendError: string | undefined;
  // Any letter case of vm asks for the VM backend; the setting is named as it was written.
  if (backendText?.toLowerCase() === "vm") {
    const written = cleanText(backendText, 40);
    backendError = vmSettingRefusal(envBackend !== undefined ? `EDIABAS_BACKEND=${written}` : `"backend": "${written}" in ${settingsName}`);
  } else if (backendText !== undefined && backendText !== "native") {
    const where = envBackend !== undefined ? "EDIABAS_BACKEND" : `${settingsName} backend`;
    backendError = `${where} is "${cleanText(backendText, 40)}"; it must be native. Fix it and restart the MCP server (restart Claude).`;
  } else if (backendText === undefined && nonEmpty(env.EDIABAS_AGENT_URL) !== undefined) {
    backendError = vmSettingRefusal("EDIABAS_AGENT_URL");
  }
  // A settings file named by a path that is not absolute was not read: a refused VM setting is still named first.
  if (settingsFile?.problem !== undefined && backendError === undefined) backendError = settingsFile.problem;
  if (backendError !== undefined) warnings.push(`${backendError} Every ediabas_* tool and bridge_health will report this until it is fixed.`);

  const historyFile = nonEmpty(env.EDIABAS_HISTORY_FILE);
  // The style's default folder, never EDIABAS_DATA_DIR.
  const historyPath = historyFile !== undefined ? expandHome(historyFile, home) : join(defaults.dataDir, "last-reads.json");

  // The engine's paths must not depend on the working directory or PATH: a bare name is looked up
  // on the inherited PATH and a relative path resolved against this server's working directory,
  // so another binary, config or runtime could run, and unlatch could clear another latch. Such a
  // path stops the engine (no default stands in for it).
  const engineProblems: string[] = [];
  const enginePath = (key: keyof LocalConfig, envName: string | undefined): string | undefined => {
    const fromEnv = envName === undefined ? undefined : nonEmpty(env[envName]);
    const value = fromEnv ?? (local[key] as string | undefined);
    if (value === undefined || isAbsoluteOrHome(value)) return value === undefined ? undefined : expandHome(value, home);
    const where = fromEnv !== undefined ? envName! : `${settingsPath}: ${key}`;
    engineProblems.push(`${fromEnv !== undefined ? envName : `${settingsName} ${key}`} is "${cleanText(value, 80)}"; it must be an absolute path or start with ~/, so the native engine is not started.`);
    warnings.push(`${where} must be an absolute path or start with ~/; the native engine is not started, and every ediabas_* tool and bridge_health will report this until it is fixed.`);
    return undefined;
  };
  const ediabasdPath = enginePath("ediabasdPath", "EDIABASD_PATH") ?? DEFAULT_EDIABASD_PATH;
  // The engine is always told its config, so the server, unlatch and a terminal run all read the
  // same one (and its stateDir). A relative value is a backendError: no default replaces it.
  const ediabasdConfig = enginePath("ediabasdConfig", undefined) ?? (local.ediabasdConfig === undefined ? defaultEngineConfigPath(env, home) : undefined);
  if (nonEmpty(env.EDIABASD_DESCRIBE_PATH) !== undefined) {
    warnings.push("EDIABASD_DESCRIBE_PATH is no longer used: the one engine (EDIABASD_PATH, else ediabasdPath) answers every request. Unset it.");
  }
  // A refused VM setting is named first; the engine paths' problems are in the warnings either way.
  if (engineProblems.length && backendError === undefined) {
    backendError = `${engineProblems.join(" ")} Fix ${engineProblems.length > 1 ? "them" : "it"} and restart the MCP server (restart Claude).`;
  }

  const dataDirEnv = nonEmpty(env.EDIABAS_DATA_DIR);
  const dataDir = dataDirEnv !== undefined ? expandHome(dataDirEnv, home) : defaults.dataDir;
  const capturesDir = local.capturesDir !== undefined ? expandHome(local.capturesDir, home) : join(dataDir, "captures");
  const vehicleOrderFile = local.vehicleOrder?.file === undefined ? undefined : expandHome(local.vehicleOrder.file, home);
  const obdReaderPath = local.obdReader?.kind === "spp" ? expandHome(local.obdReader.path, home) : undefined;
  // A relative helper path would be looked up on PATH or against the working directory, so another
  // program could run as the helper: it is never started, and the repo's build stands in.
  let obdBleEnv = nonEmpty(env.OBD_BLE_PATH);
  if (obdBleEnv !== undefined && (!isAbsoluteOrHome(obdBleEnv) || obdBleEnv === "~")) {
    warnings.push(`OBD_BLE_PATH must be an absolute path or start with ~/; it is ignored, and the obd-ble helper this repo builds (${DEFAULT_OBD_BLE_PATH}) is used.`);
    obdBleEnv = undefined;
  }
  const obdBleHelperPath = obdBleEnv !== undefined ? expandHome(obdBleEnv, home) : DEFAULT_OBD_BLE_PATH;

  // A HOME that is empty or relative would put every default folder, and any ~/ path, relative to
  // the working directory: the server does not start until each such path is set absolutely.
  const fromLocal = (key: string) => `${key} in ${settingsName}`;
  const fatal = homeFatal(home, [
    ["EDIABAS_DATA_DIR", dataDir],
    ["EDIABAS_AUDIT_LOG", auditLogPath],
    ["EDIABAS_HISTORY_FILE", historyPath],
    [fromLocal("capturesDir"), local.capturesDir === undefined ? undefined : capturesDir],
    [nonEmpty(env.EDIABASD_PATH) !== undefined ? "EDIABASD_PATH" : fromLocal("ediabasdPath"), ediabasdPath],
    // The engine's config: from config.local.json, else its default from XDG_CONFIG_HOME or HOME
    // (none without either, and every engine start would fail on it).
    [local.ediabasdConfig === undefined ? `${fromLocal("ediabasdConfig")} (or XDG_CONFIG_HOME)` : fromLocal("ediabasdConfig"), ediabasdConfig ?? ""],
    [fromLocal("vehicleOrder.file"), vehicleOrderFile],
    [fromLocal("obdReader.path"), obdReaderPath],
    ["OBD_BLE_PATH", obdBleEnv === undefined ? undefined : obdBleHelperPath],
  ]);

  return {
    ...(fatal === undefined ? {} : { fatal }),
    config: {
      auditLogPath,
      historyPath,
      dataDir,
      capturesDir,
      // Every other file the server writes from the engine's answers (sessions, sweep and census
      // state, the pre-flight cache) is under dataDir; only the captures folder can be put elsewhere.
      // The audit log is the owner's unless EDIABAS_AUDIT_LOG names another.
      ownerStore:
        historyFile === undefined ||
        dataDirEnv === undefined ||
        nonEmpty(env.EDIABAS_AUDIT_LOG) === undefined ||
        !isInside(capturesDir, dataDir),
      odometerOffsets: local.odometerOffsets ?? {},
      battery: local.battery ?? {},
      expectedSilent: local.expectedSilent ?? [],
      expectedModules: local.expectedModules,
      pinNotes: local.pinNotes ?? {},
      voltageSources: local.voltageSources ?? [],
      backendError,
      ediabasdPath,
      ediabasdConfig,
      preflight: local.preflight ?? "enforce",
      preflightExceptions: local.preflightExceptions ?? [],
      trendCodes: local.trendCodes ?? [],
      moduleLabels: local.moduleLabels ?? {},
      settingsName,
      optionChecks: local.optionChecks ?? [],
      vehicleOrder:
        local.vehicleOrder === undefined
          ? undefined
          : {
              ...(vehicleOrderFile === undefined ? {} : { file: vehicleOrderFile }),
              ...(local.vehicleOrder.ecu === undefined ? {} : { ecu: local.vehicleOrder.ecu }),
            },
      ...(local.obdReader === undefined
        ? {}
        : local.obdReader.kind === "ble"
          ? { obdReader: local.obdReader }
          : obdReaderPath === undefined
            ? {}
            : { obdReader: { ...local.obdReader, path: obdReaderPath } }),
      obdBleHelperPath,
    },
    warnings,
  };
}
