import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanText } from "./errors.js";
import type { PolicyGuard } from "./policy.js";

/** config.local.json at the repo root (git-ignored): two levels above both src/ and dist/. */
export const DEFAULT_LOCAL_CONFIG_PATH = fileURLToPath(new URL("../../config.local.json", import.meta.url));

/** Keys config.local.json may set. Keys starting with "_" are comments and ignored. */
const LOCAL_KEYS = ["vmName", "vmMac", "agentPort", "voltageSources", "backend", "ediabasdPath", "ediabasdConfig", "dotnetRoot", "describeEnginePath"] as const;

/** ediabasd's Release build in this repo: two levels above both src/ and dist/. */
export const DEFAULT_EDIABASD_PATH = fileURLToPath(new URL("../../engine/ediabasd-net/bin/Release/net10.0/ediabasd", import.meta.url));

export type Backend = "vm" | "native";

/** One extra voltage reading for ediabas_vehicle_status (config.local.json `voltageSources`). */
export interface VoltageSource {
  ecu: string;
  job: string;
}

/** The most voltage sources: with the four fixed readings they fill one /ediabas/jobs batch (20). */
export const VOLTAGE_SOURCES_MAX = 16;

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
  /** Keychain generic-password item. */
  keychainService: string;
  keychainAccount: string;
  /** Extra voltage readings ediabas_vehicle_status runs, in order (config.local.json only). */
  voltageSources: VoltageSource[];
  /** Where the ediabas_* tools go: the VM agent (default) or the native engine (EDIABAS_BACKEND). */
  backend: Backend;
  /** Set when EDIABAS_BACKEND or config.local.json backend is neither vm nor native: every ediabas_* tool reports it. */
  backendError: string | undefined;
  /** The ediabasd executable (EDIABASD_PATH, else config.local.json, else this repo's Release build). */
  ediabasdPath: string;
  /** Passed to ediabasd as --config; undefined means ediabasd's own XDG default. */
  ediabasdConfig: string | undefined;
  /** Passed to ediabasd as DOTNET_ROOT when set. */
  dotnetRoot: string | undefined;
  /**
   * Native only (opt-in): a second ediabasd, the Zig engine, that answers ediabas_list_ecus and
   * ediabas_describe; jobs and health stay on ediabasdPath's engine (EDIABASD_DESCRIBE_PATH, else
   * config.local.json). Undefined on the VM backend, and by default.
   */
  describeEnginePath: string | undefined;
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
  dotnetRoot?: string;
  describeEnginePath?: string;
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
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) {
      warnings.push(`${path}: ${key} must be a non-empty string; it is ignored.`);
      continue;
    }
    if (key === "vmName") out.vmName = text;
    else if (key === "vmMac") out.vmMac = text;
    else if (key === "backend") out.backend = text;
    else if (key === "ediabasdPath") out.ediabasdPath = text;
    else if (key === "ediabasdConfig") out.ediabasdConfig = text;
    else if (key === "describeEnginePath") out.describeEnginePath = text;
    else out.dotnetRoot = text;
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

/**
 * Build the configuration. Each setting comes from its environment variable, else from
 * config.local.json (`localConfigPath`; not read when undefined), else its default. The VM's
 * MAC has no default: without one, discovery reads it from UTM's config for the VM.
 */
export function loadConfig(
  env: Env = process.env,
  home: string = homedir(),
  localConfigPath?: string,
): { config: Config; warnings: string[] } {
  const warnings: string[] = [];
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
    nonEmpty(env.EDIABAS_AUDIT_LOG) ?? join(home, "Library", "Logs", "ediabas-bridge", "audit.log"),
    home,
  );

  const vmName = nonEmpty(env.EDIABAS_VM_NAME) ?? local.vmName ?? DEFAULTS.vmName;

  const envBackend = nonEmpty(env.EDIABAS_BACKEND);
  const backendText = envBackend ?? local.backend ?? "vm";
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
        : join(home, "Library", "Application Support", "ediabas-bridge", "last-reads.json");

  // Only the native backend has engines to split; on the VM backend the key means nothing.
  const describeEnginePath = backend === "native" ? (nonEmpty(env.EDIABASD_DESCRIBE_PATH) ?? local.describeEnginePath) : undefined;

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
      keychainService: DEFAULTS.keychainService,
      keychainAccount: DEFAULTS.keychainAccount,
      voltageSources: local.voltageSources ?? [],
      backend,
      backendError,
      ediabasdPath: expandHome(nonEmpty(env.EDIABASD_PATH) ?? local.ediabasdPath ?? DEFAULT_EDIABASD_PATH, home),
      ediabasdConfig: local.ediabasdConfig === undefined ? undefined : expandHome(local.ediabasdConfig, home),
      dotnetRoot: local.dotnetRoot === undefined ? undefined : expandHome(local.dotnetRoot, home),
      describeEnginePath: describeEnginePath === undefined ? undefined : expandHome(describeEnginePath, home),
    },
    warnings,
  };
}
