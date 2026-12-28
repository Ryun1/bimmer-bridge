/**
 * bimmer-bridge-setup's checks: the bridge's settings, the engine's health judged as the server
 * judges it before a car tool, the SGBD folder's files and the cable. The cable is not opened (the
 * engine's `health` only looks it up) and nothing is sent. The one thing written is the engine's own:
 * a line in its audit log, as for every request.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { loadConfig } from "../config.js";
import { checkEngineHealth, engineChecksFor, unlatchCommandFor } from "../engineHealth.js";
import { checkEnginePin, type EnginePinCheck } from "../enginePin.js";
import { BridgeError, cleanText } from "../errors.js";
import { cableLine, holderLines } from "../format.js";
import { type LatchFs, MacLatch, latchWhy } from "../macLatch.js";
import { CHILD_ENV_KEYS, NativeHealthSchema, type NativeHealth } from "../nativeClient.js";
import { PolicyGuard, fileSha256 } from "../policy.js";
import { SERVER_VERSION } from "../server.js";
import { TelegramRule } from "../telegramRule.js";
import { configThere } from "./configFile.js";
import { countSgbd, ecuSubfolder } from "./folders.js";

export type Check = { level: "ok" | "FAIL" | "note"; text: string };
/** `engine`: the engine itself did not run or answer, so its config is not to blame. */
export type HealthRun = { health: NativeHealth } | { failed: string; engine?: true };

const HEALTH_TIMEOUT_MS = 10_000;
/** ediabasd's exit code for a config it refuses. */
const EXIT_CONFIG = 78;

/**
 * `ediabasd health` on `configPath`, or why it gave none: every line it wrote when it refused its
 * config, or that it did not start. A build the engine pin refuses is not started, as in the server.
 */
export function runHealth(
  binary: string,
  configPath: string | undefined,
  env: Record<string, string | undefined>,
  pin: (binary: string) => EnginePinCheck = checkEnginePin,
): Promise<HealthRun> {
  const pinned = pin(binary);
  if (!pinned.ok) return Promise.resolve({ failed: pinned.message.replace("Tell the user to run", "Run"), engine: true });
  const args = ["health", ...(configPath === undefined ? [] : ["--config", configPath])];
  // The variables the server gives the engine, so the two runs read the same folders.
  const childEnv = Object.fromEntries(CHILD_ENV_KEYS.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]])));
  return new Promise((done) => {
    execFile(binary, args, { env: childEnv, timeout: HEALTH_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error !== null) {
        const lines = stderr.split("\n").map((l) => l.replace(/^ediabasd: /, "").trim()).filter((l) => l !== "");
        const how = error.killed ? "gave no answer in 10 s" : typeof error.code === "string" ? `did not start (${error.code})` : `ended with code ${error.code ?? error.signal}`;
        done({ failed: lines.length > 0 ? cleanText(lines.join("; "), 2000) : `${binary} ${how}`, ...(error.code === EXIT_CONFIG ? {} : { engine: true as const }) });
        return;
      }
      try {
        done({ health: NativeHealthSchema.parse(JSON.parse(stdout)) });
      } catch {
        done({ failed: `${binary} health gave something that is not an answer: is it the bridge's own ediabasd?`, engine: true });
      }
    });
  });
}

/** Tries the latch folder by its access rights only: a folder that is not there yet counts when it could be made. */
function lookOnly(): Pick<LatchFs, "mkdirSync" | "writeFileSync" | "unlinkSync"> {
  let couldMake: string | undefined;
  const writable = (dir: string) => accessSync(dir, constants.W_OK | constants.X_OK);
  return {
    writeFileSync: (path) => {
      if (dirname(path) !== couldMake) writable(dirname(path));
    },
    mkdirSync: (dir) => {
      let above = dirname(dir);
      while (!existsSync(above) && dirname(above) !== above) above = dirname(above);
      writable(above);
      couldMake = dir;
    },
    unlinkSync: () => {},
  };
}

/** Why the server would start no engine with these settings, or undefined. */
export function settingsStop(loaded: ReturnType<typeof loadConfig>): string | undefined {
  return loaded.fatal ?? loaded.config.backendError;
}

/** The checks in the order they are printed. `run` is null when the engine was not asked, as the settings stop it (settingsStop). */
export function checksOf(loaded: ReturnType<typeof loadConfig>, run: HealthRun | null): Check[] {
  const { config, warnings, fatal } = loaded;
  const out: Check[] = [];
  const add = (level: Check["level"], text: string) => out.push({ level, text });
  if (fatal !== undefined) add("FAIL", fatal);
  const refused = config.backendError;
  if (refused !== undefined) add("FAIL", refused);
  for (const w of warnings) if (refused === undefined || !w.startsWith(refused)) add("note", w);

  if (run === null) return out;
  if ("failed" in run) {
    const path = config.ediabasdConfig;
    if (run.engine) {
      add("FAIL", `the engine did not run: ${run.failed.replace(/\.$/, "")}. Install or build the bridge again if that does not say what to do.`);
      return out;
    }
    const fix = path !== undefined && configThere(path) ? `Fix ${path}, or what the message names, and run this again.` : "Run bimmer-bridge-setup with no option to write the engine's config.";
    add("FAIL", `the engine: ${run.failed}. ${fix}`);
    return out;
  }
  const h = run.health;

  const engine = `engine ${cleanText(h.engine, 80)} ${cleanText(h.version, 80)}`;
  if (h.version.trim() === SERVER_VERSION) add("ok", engine);
  else add("FAIL", `${engine}, but the server is ${SERVER_VERSION}: install or build the bridge again, so that both come from one build.`);

  const policy = PolicyGuard.load();
  const checks = engineChecksFor(config, {
    policySha256: policy.sha256,
    telegramsSha256: fileSha256() ?? null,
    telegramRule: TelegramRule.load(),
    macLatch: new MacLatch({ now: Date.now, log: () => {} }),
  });
  if (policy.error) add("FAIL", `the job policy could not be loaded (${policy.error}): install or build the bridge again.`);
  try {
    checkEngineHealth(h, { ...checks, latchFs: lookOnly() }, true);
    add("ok", `engine and server hold the same rules; not latched; state folder ${cleanText(h.stateDir ?? "", 300)}`);
  } catch (e) {
    // The server's words for a latch tell Claude to leave it to the user, who is the one reading here.
    if (h.latch && e instanceof BridgeError && e.code === "frame_refused")
      add(
        "FAIL",
        `latched since ${cleanText(h.latch.at, 40)}: ${latchWhy(h.latch)}. Every job is refused until you clear it. Read what was refused first ` +
          `("The latch" in docs/install.md), then run: ${unlatchCommandFor(config)}`,
      );
    else add("FAIL", e instanceof Error ? e.message : String(e));
  }

  const files = countSgbd(h.ecuPath);
  if (!isAbsolute(h.ecuPath))
    add("FAIL", `the SGBD folder ${h.ecuPath} is not an absolute path, so Claude would look for it in another folder. Set ecuPath in ${config.ediabasdConfig ?? "the engine's config"} to its whole path.`);
  else if (files !== null && files > 0) add("ok", `${files} SGBD files in ${h.ecuPath}`);
  else {
    const inside = ecuSubfolder(h.ecuPath);
    const where = files === null ? `the SGBD folder ${h.ecuPath} cannot be read` : `no .prg or .grp file in the SGBD folder ${h.ecuPath}`;
    add("FAIL", `${where}. Set ecuPath in ${config.ediabasdConfig ?? "the engine's config"} to ${inside ?? "the folder that holds them"}.`);
  }

  for (const c of cableChecks(h.cable)) out.push(c);
  return out;
}

/** The cable, never a failure: bridge_health's lines, but for the two that tell Claude what to ask the user. */
function cableChecks(cable: NativeHealth["cable"]): Check[] {
  const others = holderLines(cable.holders ?? []).map((l) => l.replace(/^WARNING: /, ""));
  if (cable.holdersFailed === true) others.push("the engine could not check which programs have the cable open; car reads are refused while that check fails.");
  const line =
    cable.state === "absent"
      ? 'no K+DCAN cable on this computer: plug it in before a read. If a Windows VM has it, read "The cable" in docs/install.md before you take it back.'
      : cableLine(cable);
  const level = cable.state === "free" && others.length === 0 ? "ok" : "note";
  return [{ level, text: line }, ...others.map((text) => ({ level: "note" as const, text }))];
}

/** One line a check, its level in a column of its own. */
export function checkLines(checks: Check[]): string {
  return checks.map((c) => `${c.level.padEnd(6)}${c.text}`).join("\n");
}
