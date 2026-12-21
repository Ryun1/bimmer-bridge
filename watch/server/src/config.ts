import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** config.local.json at the repo root (git-ignored): three levels above both src/ and dist/. */
export const DEFAULT_LOCAL_CONFIG_PATH = fileURLToPath(new URL("../../../config.local.json", import.meta.url));

/**
 * The keys of config.local.json this server reads. The file is shared with the bridge's own MCP
 * server: every other key is the bridge's and is passed over in silence, so no setting of the
 * bridge's ever warns here. A key that differs from one of these only by case is a warning.
 */
const WATCH_KEYS = ["vmName", "vmMac", "agentPort"] as const;

export interface WatchConfig {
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
  /** Keychain generic-password item. */
  keychainService: string;
  keychainAccount: string;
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

/** UTM's config.plist for the VM called `vmName` (UTM's sandboxed Documents folder). */
export function utmConfigPath(home: string, vmName: string): string {
  return join(home, "Library", "Containers", "com.utmapp.UTM", "Data", "Documents", `${vmName}.utm`, "config.plist");
}

interface LocalWatchConfig {
  vmName?: string;
  vmMac?: string;
  agentPort?: number;
}

/**
 * Read this server's keys from config.local.json. A missing file is normal (empty result); a file
 * that cannot be read or parsed, or a bad value of one of this server's keys, is a warning, never
 * a crash, and only the valid keys are used.
 */
function readLocalConfig(path: string, warnings: string[]): LocalWatchConfig {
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
  const out: LocalWatchConfig = {};
  for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
    if (!(WATCH_KEYS as readonly string[]).includes(key)) {
      const meant = WATCH_KEYS.find((k) => k.toLowerCase() === key.toLowerCase());
      if (meant !== undefined) warnings.push(`${path}: unknown key "${key}" is ignored (did you mean "${meant}"? Key names are case-sensitive).`);
      continue;
    }
    if (key === "agentPort") {
      if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535) out.agentPort = value;
      else warnings.push(`${path}: agentPort must be a whole number from 1 to 65535; it is ignored.`);
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) {
      warnings.push(`${path}: ${key} must be a non-empty string; it is ignored.`);
      continue;
    }
    if (key === "vmName") out.vmName = text;
    else out.vmMac = text;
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
 * Build the configuration. Each setting comes from its environment variable (EDIABAS_AGENT_URL,
 * EDIABAS_AGENT_PORT, EDIABAS_VM_NAME, EDIABAS_VM_MAC, EDIABAS_AGENT_TOKEN), else from
 * config.local.json (`localConfigPath`; not read when undefined: vmName, vmMac, agentPort), else
 * its default. The VM's MAC has no default: without one, discovery reads it from UTM's config for the VM.
 */
export function loadWatchConfig(env: Env = process.env, home: string = homedir(), localConfigPath?: string): { config: WatchConfig; warnings: string[] } {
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

  const vmName = nonEmpty(env.EDIABAS_VM_NAME) ?? local.vmName ?? DEFAULTS.vmName;

  return {
    config: {
      agentUrl,
      agentPort,
      vmMac: nonEmpty(env.EDIABAS_VM_MAC) ?? local.vmMac,
      vmName,
      utmConfigPath: utmConfigPath(home, vmName),
      envToken: nonEmpty(env.EDIABAS_AGENT_TOKEN),
      keychainService: DEFAULTS.keychainService,
      keychainAccount: DEFAULTS.keychainAccount,
    },
    warnings,
  };
}
