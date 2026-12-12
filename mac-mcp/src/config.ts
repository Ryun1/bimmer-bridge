// A cut copy of part of this file is vm-watch/src/config.ts (docs/development.md): a change to the shared part is made in both.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PINNED_ENGINE_PATH } from "./enginePin.js";
import { cleanText } from "./errors.js";
import type { PolicyGuard } from "./policy.js";
import type { TrendCode } from "./trend.js";

/** config.local.json at the repo root (git-ignored): two levels above both src/ and dist/. */
export const DEFAULT_LOCAL_CONFIG_PATH = fileURLToPath(new URL("../../config.local.json", import.meta.url));

/** Keys config.local.json may set. Keys starting with "_" are comments and ignored. */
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
] as const;

/** Keys an older config.local.json may still hold: each is a warning that says why, and is ignored. */
export const RETIRED_KEYS: Readonly<Record<string, string>> = {
  dotnetRoot: "the engine is the Zig ediabasd, which needs no .NET runtime",
  describeEnginePath: "the one engine (ediabasdPath) answers every request",
};

/** ediabasd's Zig build in this repo, the one binary dev/update-mac.sh pins (enginePin.ts). */
export const DEFAULT_EDIABASD_PATH = PINNED_ENGINE_PATH;

export type Backend = "vm" | "native";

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
  /** Full base URL of the agent (no trailing slash). Skips discovery when set. */
  agentUrl: string | undefined;
  /** Port used with a discovered VM address. */
  agentPort: number;
  /**
   * The VM's MAC address from EDIABAS_VM_MAC or config.local.json (compared numerically, byte
   * by byte). When undefined, discovery reads it from UTM's config for the VM (`utmConfigPath`).
   */
  vmMac: string | undefined;
  /** UTM VM name, for messages and finding the VM's UTM config. */
  vmName: string;
  /** UTM's config.plist for the VM named `vmName`: where the VM's MAC is read from. */
  utmConfigPath: string;
  /** Token fallback when the Keychain has none. */
  envToken: string | undefined;
  /** Absolute path of the Mac-side audit log. */
  auditLogPath: string;
  /**
   * Absolute path of the previous-read store (the last car read of each history job). Undefined,
   * so nothing is stored or compared, when the agent URL comes from EDIABAS_AGENT_URL (a dev or
   * replay server) and EDIABAS_HISTORY_FILE is not set: such a server never writes the owner's store.
   * The native backend does not use the agent URL and always has a store.
   */
  historyPath: string | undefined;
  /**
   * Absolute path of the data directory (snapshots, sessions, captures). Undefined when the agent
   * URL comes from EDIABAS_AGENT_URL and EDIABAS_DATA_DIR is not set, as for `historyPath`.
   */
  dataDir: string | undefined;
  /** Where captures are stored: config.local.json `capturesDir`, else `<dataDir>/captures`. Undefined when `dataDir` is. */
  capturesDir: string | undefined;
  /**
   * True when a native engine's reads would go to the owner's own store: EDIABAS_DATA_DIR or EDIABAS_HISTORY_FILE is not set,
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
  /** Keychain generic-password item. */
  keychainService: string;
  keychainAccount: string;
  /** Extra voltage readings ediabas_vehicle_status runs, in order (config.local.json only). */
  voltageSources: VoltageSource[];
  /** Where the ediabas_* tools go: the native engine (default) or the VM agent (EDIABAS_BACKEND; the default with EDIABAS_AGENT_URL set). */
  backend: Backend;
  /**
   * Set when EDIABAS_BACKEND or config.local.json backend is neither vm nor native, or on native
   * when an engine path (ediabasdPath, ediabasdConfig) is not
   * absolute: every ediabas_* tool reports it, and on native bridge_health too and no engine starts.
   */
  backendError: string | undefined;
  /** The ediabasd executable (EDIABASD_PATH, else config.local.json, else this repo's Zig build). */
  ediabasdPath: string;
  /**
   * Passed to ediabasd as --config, and named in the unlatch command: ediabasdConfig, else on
   * native the engines' own default (defaultEngineConfigPath). Undefined on the VM backend, and on
   * native only with no absolute XDG_CONFIG_HOME or home (the engine then reports that itself).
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
  /** Options ediabas_module_check answers from fa.trc, as the owner named them (config.local.json only). */
  optionChecks: OptionCheck[];
  /** Where the vehicle order comes from (config.local.json only); undefined when nothing is set. */
  vehicleOrder: VehicleOrderSettings | undefined;
}

export const DEFAULTS = {
  agentPort: 8765,
  vmName: "Windows",
  keychainService: "ediabas-bridge",
  keychainAccount: "agent",
} as const;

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

/** UTM's config.plist for the VM called `vmName` (UTM's sandboxed Documents folder). */
export function utmConfigPath(home: string, vmName: string): string {
  return join(home, "Library", "Containers", "com.utmapp.UTM", "Data", "Documents", `${vmName}.utm`, "config.plist");
}

interface LocalConfig {
  vmName?: string;
  vmMac?: string;
  agentPort?: number;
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
export function voltageSourceErrors(sources: VoltageSource[], policy: PolicyGuard): string[] {
  if (policy.error) return [];
  const out: string[] = [];
  sources.forEach((s, i) => {
    const v = policy.evaluate(s);
    if (!v.allowed) out.push(`config.local.json voltageSources[${i}] (${cleanText(s.ecu, 80)} ${cleanText(s.job, 80)}) is refused by the job policy (rule ${v.rule}).`);
  });
  return out;
}

/**
 * Read config.local.json. A missing file is normal (empty result); anything wrong with it is a
 * warning, never a crash, and only the valid keys are used.
 */
export function readLocalConfig(path: string, warnings: string[]): LocalConfig {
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
    if (key === "agentPort") {
      if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535) out.agentPort = value;
      else warnings.push(`${path}: agentPort must be a whole number from 1 to 65535; it is ignored.`);
      continue;
    }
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
    const text = typeof value === "string" ? value.trim() : "";
    if (key === "capturesDir" && text && !isAbsoluteOrHome(text)) {
      warnings.push(`${path}: capturesDir must be an absolute path or start with ~/; it is ignored.`);
      continue;
    }
    if (!text) {
      warnings.push(`${path}: ${key} must be a non-empty string; it is ignored.`);
      continue;
    }
    if (key === "vmName") out.vmName = text;
    else if (key === "vmMac") out.vmMac = text;
    else if (key === "capturesDir") out.capturesDir = text;
    else if (key === "backend") out.backend = text;
    else if (key === "ediabasdPath") out.ediabasdPath = text;
    else if (key === "ediabasdConfig") out.ediabasdConfig = text;
  }
  return out;
}

/** True when `url` is an absolute http(s) URL. */
export function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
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
 * Build the configuration. Each setting comes from its environment variable, else from
 * config.local.json (`localConfigPath`; not read when undefined), else its default. The VM's
 * MAC has no default: without one, discovery reads it from UTM's config for the VM. `paths` picks
 * the default folders; it is "macos" unless the caller passes one (production callers pass
 * hostPathStyle()), so a test means the same on every host.
 */
export function loadConfig(
  env: Env = process.env,
  home: string = homedir(),
  localConfigPath?: string,
  paths: PathStyle = "macos",
): { config: Config; warnings: string[] } {
  const warnings: string[] = [];
  const defaults = defaultFolders(paths, env, home);
  const local = localConfigPath === undefined ? {} : readLocalConfig(localConfigPath, warnings);

  let agentUrl = nonEmpty(env.EDIABAS_AGENT_URL);
  if (agentUrl !== undefined) {
    agentUrl = agentUrl.replace(/\/+$/, "");
    if (!isHttpUrl(agentUrl)) {
      warnings.push("EDIABAS_AGENT_URL is not a valid http(s) URL; every tool will report this until it is fixed.");
    }
  }

  let agentPort: number = local.agentPort ?? DEFAULTS.agentPort;
  const portText = nonEmpty(env.EDIABAS_AGENT_PORT);
  if (portText !== undefined) {
    const n = Number(portText);
    if (/^\d+$/.test(portText) && n >= 1 && n <= 65535) agentPort = n;
    else warnings.push(`EDIABAS_AGENT_PORT is not a valid port; using ${agentPort}.`);
  }

  const auditLogPath = expandHome(
    nonEmpty(env.EDIABAS_AUDIT_LOG) ?? join(defaults.logDir, "audit.log"),
    home,
  );

  const envBackend = nonEmpty(env.EDIABAS_BACKEND);
  // Native is the default. A set agent URL (the replay agent, a dev shell) names an agent, so with
  // no backend given it means the VM: never the cable on this Mac, nor the owner's data store.
  const backendText = envBackend ?? local.backend ?? (agentUrl !== undefined ? "vm" : "native");
  let backend: Backend = "vm";
  let backendError: string | undefined;
  if (backendText === "vm" || backendText === "native") {
    backend = backendText;
  } else {
    const where = envBackend !== undefined ? "EDIABAS_BACKEND" : "config.local.json backend";
    backendError = `${where} is "${cleanText(backendText, 40)}"; it must be vm or native. Fix it and restart the MCP server (restart Claude).`;
    warnings.push(`${backendError} Every ediabas_* tool will report this until it is fixed.`);
  }

  const historyFile = nonEmpty(env.EDIABAS_HISTORY_FILE);
  // As with the token (envOnly), an overridden agent URL is a dev or replay agent: its reads are
  // not the car's, so they go to the default store only when EDIABAS_HISTORY_FILE names one. The
  // native backend never uses the agent URL, so a leftover one does not turn its store off.
  const historyPath =
    historyFile !== undefined
      ? expandHome(historyFile, home)
      : agentUrl !== undefined && backend !== "native"
        ? undefined
        : join(defaults.dataDir, "last-reads.json"); // the style's default folder, never EDIABAS_DATA_DIR

  // The engine's paths must not depend on the working directory or PATH: a bare name is looked up
  // on the inherited PATH and a relative path resolved against this server's working directory,
  // so another binary, config or runtime could run, and unlatch could clear another latch. On
  // native such a path stops the engine (no default stands in for it); on the VM backend the keys
  // are unused, and a relative one is ignored.
  const engineProblems: string[] = [];
  const enginePath = (key: keyof LocalConfig, envName: string | undefined): string | undefined => {
    const fromEnv = envName === undefined ? undefined : nonEmpty(env[envName]);
    const value = fromEnv ?? (local[key] as string | undefined);
    if (value === undefined || isAbsoluteOrHome(value)) return value === undefined ? undefined : expandHome(value, home);
    const where = fromEnv !== undefined ? envName! : `${localConfigPath}: ${key}`;
    if (backend === "native") {
      engineProblems.push(`${fromEnv !== undefined ? envName : `config.local.json ${key}`} is "${cleanText(value, 80)}"; it must be an absolute path or start with ~/, so the native engine is not started.`);
      warnings.push(`${where} must be an absolute path or start with ~/; the native engine is not started, and every ediabas_* tool and bridge_health will report this until it is fixed.`);
    } else {
      warnings.push(`${where} must be an absolute path or start with ~/; it is ignored.`);
    }
    return undefined;
  };
  const ediabasdPath = enginePath("ediabasdPath", "EDIABASD_PATH") ?? DEFAULT_EDIABASD_PATH;
  // On native the engine is always told its config, so the server, unlatch and a terminal run all
  // read the same one (and its stateDir). A relative value is a backendError: no default replaces it.
  const ediabasdConfig =
    enginePath("ediabasdConfig", undefined) ??
    (backend === "native" && local.ediabasdConfig === undefined ? defaultEngineConfigPath(env, home) : undefined);
  if (nonEmpty(env.EDIABASD_DESCRIBE_PATH) !== undefined) {
    warnings.push("EDIABASD_DESCRIBE_PATH is no longer used: the one engine (EDIABASD_PATH, else ediabasdPath) answers every request. Unset it.");
  }
  if (engineProblems.length) {
    backendError = `${engineProblems.join(" ")} Fix ${engineProblems.length > 1 ? "them" : "it"} and restart the MCP server (restart Claude).`;
  }

  // The data directory follows the same rule as historyPath: a dev or replay agent writes nothing
  // there unless EDIABAS_DATA_DIR names a directory.
  const dataDirEnv = nonEmpty(env.EDIABAS_DATA_DIR);
  const dataDir =
    dataDirEnv !== undefined
      ? expandHome(dataDirEnv, home)
      : agentUrl !== undefined && backend !== "native"
        ? undefined
        : defaults.dataDir;
  const capturesDir =
    dataDir === undefined ? undefined : local.capturesDir !== undefined ? expandHome(local.capturesDir, home) : join(dataDir, "captures");

  const vmName = nonEmpty(env.EDIABAS_VM_NAME) ?? local.vmName ?? DEFAULTS.vmName;

  return {
    config: {
      agentUrl,
      agentPort,
      vmMac: nonEmpty(env.EDIABAS_VM_MAC) ?? local.vmMac,
      vmName,
      utmConfigPath: utmConfigPath(home, vmName),
      envToken: nonEmpty(env.EDIABAS_AGENT_TOKEN),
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
        dataDir === undefined ||
        capturesDir === undefined ||
        !isInside(capturesDir, dataDir),
      odometerOffsets: local.odometerOffsets ?? {},
      battery: local.battery ?? {},
      expectedSilent: local.expectedSilent ?? [],
      expectedModules: local.expectedModules,
      pinNotes: local.pinNotes ?? {},
      keychainService: DEFAULTS.keychainService,
      keychainAccount: DEFAULTS.keychainAccount,
      voltageSources: local.voltageSources ?? [],
      backend,
      backendError,
      ediabasdPath,
      ediabasdConfig,
      preflight: local.preflight ?? "enforce",
      preflightExceptions: local.preflightExceptions ?? [],
      trendCodes: local.trendCodes ?? [],
      moduleLabels: local.moduleLabels ?? {},
      optionChecks: local.optionChecks ?? [],
      vehicleOrder:
        local.vehicleOrder === undefined
          ? undefined
          : {
              ...(local.vehicleOrder.file === undefined ? {} : { file: expandHome(local.vehicleOrder.file, home) }),
              ...(local.vehicleOrder.ecu === undefined ? {} : { ecu: local.vehicleOrder.ecu }),
            },
    },
    warnings,
  };
}
