/**
 * What this Mac checks of the engine: its health before anything is sent (checkEngineHealth), and,
 * as NativeClient's hooks, the client's cancel before each job line (callCancelledCheck) and what
 * the engine says it sent after each (sentChecker).
 */
import { callScope } from "./callState.js";
import type { Config } from "./config.js";
import { BridgeError, callCancelled, cleanText, configError, enginePolicyMismatch, engineWithoutPolicy, engineWithoutSentLog, gateMismatch, sentFrameRefused, sentRecordUnusable, telegramRuleUnavailable } from "./errors.js";
import { type LatchFs, type MacLatch, bridgeStoppedSentence, latchConcept, latchFrame, latchedRefusal, noPersistentLatchRefusal } from "./macLatch.js";
import { gateMatches, type NativeClientOptions, type NativeHealth } from "./nativeClient.js";
import { framesDigest, judgeSent, sentFrames, type SentFinding } from "./sentCheck.js";
import type { TelegramRule } from "./telegramRule.js";

/** Every ediabas_* tool's refusal on a replay build whose reads would go to the owner's store; `settings` names the settings file. */
const replayOwnerStore = (settings: string) =>
  "The engine is a replay build (its cable is a recording), and this server would file what it reads in the owner's store. " +
  "Set EDIABAS_DATA_DIR to the rehearsal's own folder, or set ediabasdPath to the installed engine. Nothing was sent. " +
  `A capturesDir in ${settings} must be inside EDIABAS_DATA_DIR too, and EDIABAS_AUDIT_LOG must name the rehearsal's own audit log.`;

/** A car tool's refusal on native when the engine's state folder is not from its config (`stateDir`). */
function stateFromEnvironment(stateDir: string, configPath: string | undefined): string {
  return (
    `The engine's state folder (${stateDir}) comes from the environment, not from its config, so a run from a terminal with other settings would keep another latch for the same cable. ` +
    `Nothing was sent. Tell the user to add "stateDir": "${stateDir}" to ${configPath ?? "the engine's config"} and restart Claude (the engine reads stateDir only when it starts), then try again.`
  );
}

/**
 * A car tool's refusal on native when the engine reports no `stateDirFrom`: it was built before the
 * `stateDir` key, which it would refuse as unknown (exit 78), so it must be rebuilt before the key is added.
 */
function engineBeforeStateDir(engine: string, version: string, stateDir: string | null, configPath: string | undefined): string {
  const config = configPath ?? "the engine's config";
  const line = stateDir !== null ? `"stateDir": "${stateDir}"` : `"stateDir" (an absolute folder for its latch)`;
  return (
    `This engine (${engine} ${version}) is older than the stateDir key: it would refuse that key as unknown and not start. Nothing was sent. ` +
    `Tell the user to rebuild every engine that reads ${config} (the .NET engine with DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release reference/engine/ediabasd-net, the Zig engine by rebuilding or reinstalling the bridge, from a source checkout with scripts/update-mac.sh; ` +
    `docs/development.md, "Running the bridge from a checkout"), then add ${line} to ${config} and restart Claude.`
  );
}

/** What an engine's health is checked against (checkEngineHealth). */
export interface EngineChecks {
  /** SHA-256 of this Mac's policy/policy.json; null when unreadable. */
  policySha256: string | null;
  /** SHA-256 of this Mac's policy/telegrams.json; null when unreadable. */
  telegramsSha256: string | null;
  /** The reads would go to the owner's own store (ServerParts.ownerStore). */
  ownerStore: boolean;
  macLatch: MacLatch;
  unlatchCommand: string;
  engineConfigPath: string | undefined;
  /** How messages name the settings file (Config.settingsName); default config.local.json. */
  settingsName?: string | undefined;
  /** The Mac's telegram rule, loaded once on first use. */
  telegramRule: () => TelegramRule;
  /** How the latch folder is tried (noPersistentLatchRefusal); default node:fs, a real trial file. Only bimmer-bridge-setup, which sends no job, passes one that looks and writes nothing. */
  latchFs?: Pick<LatchFs, "mkdirSync" | "writeFileSync" | "unlinkSync"> | undefined;
}

/** A word as a POSIX shell reads it back: as it is when it is safe, else in single quotes. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * The command that clears the latch: the same binary and config as the child, as the config's
 * stateDir decides the folder whose latch unlatch clears. There is a config path unless there is
 * no home (the engine says so).
 */
export function unlatchCommandFor(config: Config): string {
  return config.ediabasdConfig
    ? `${shellQuote(config.ediabasdPath)} --config ${shellQuote(config.ediabasdConfig)} unlatch`
    : `${shellQuote(config.ediabasdPath)} unlatch`;
}

/** The checks' inputs for a loaded configuration: the server's (createAppServer) and bimmer-bridge-setup's are made here, so the two judge an engine alike. */
export function engineChecksFor(
  config: Config,
  parts: { policySha256: string | null; telegramsSha256: string | null; telegramRule: TelegramRule; macLatch: MacLatch },
): EngineChecks {
  return {
    policySha256: parts.policySha256,
    telegramsSha256: parts.telegramsSha256,
    ownerStore: config.ownerStore,
    macLatch: parts.macLatch,
    unlatchCommand: unlatchCommandFor(config),
    engineConfigPath: config.ediabasdConfig,
    settingsName: config.settingsName,
    telegramRule: () => parts.telegramRule,
  };
}

/**
 * The checks of an engine's health before anything is sent: the one function the pre-flight of
 * every ediabas_* tool and the check of a fresh engine before its first job (NativeClient
 * onFreshChild) both apply. Throws the refusal (nothing sent). The policy and gate always; with
 * `sendsJobs` (a car tool, or a job line) also the latch, the state folder and the second check's
 * needs. Observes the engine's latch into this Mac's (macLatch.observe) on the way.
 */
export function checkEngineHealth(h: NativeHealth, c: EngineChecks, sendsJobs: boolean): { replay: boolean } {
  // Compared whole, not by version: two files with the same version can still differ. An engine
  // that reports no hash cannot be compared, so it is refused too.
  const macSha = c.policySha256;
  if (!h.policySha256) throw engineWithoutPolicy(h.engine, h.version);
  if (macSha && h.policySha256.toLowerCase() !== macSha) throw enginePolicyMismatch(h.engine, h.policySha256.toLowerCase(), macSha);
  const macTelegrams = c.telegramsSha256;
  if (!gateMatches(h.gate, macTelegrams)) throw gateMismatch(h.gate?.list ?? null, macTelegrams ? macTelegrams.slice(0, 12).toLowerCase() : null);
  // A replay build's answers are a recording's: never filed in the owner's store, and marked on every answer.
  const replay = h.cable.state === "replay";
  if (replay && c.ownerStore) throw configError(replayOwnerStore(c.settingsName ?? "config.local.json"));
  // A tool that sends jobs (toolDef.ts reach "car"), in this order: the latch checks first (a latched bridge
  // always answers as latched), then where the state folder comes from, then that the latch can
  // be kept on disk. A replay build's state folder is the rehearsal's own, from its environment.
  if (sendsJobs) {
    c.macLatch.observe(h);
    const latched = latchedRefusal(h.latch, c.macLatch, c.unlatchCommand);
    if (latched !== null) throw new BridgeError("frame_refused", latched);
    if (!replay && h.stateDirFrom === undefined)
      throw configError(engineBeforeStateDir(cleanText(h.engine), cleanText(h.version), h.stateDir ? cleanText(h.stateDir) : null, c.engineConfigPath));
    if (!replay && h.stateDirFrom !== "config") throw configError(stateFromEnvironment(h.stateDir ? cleanText(h.stateDir) : "(none)", c.engineConfigPath));
    const noLatch = noPersistentLatchRefusal(h.latchPath, c.engineConfigPath, c.latchFs);
    if (noLatch !== null) throw configError(noLatch);
    // The Mac's second check (C5) needs the engine's record of what it sent, and its own rule.
    if (h.sentLog !== 1) throw engineWithoutSentLog(h.engine, h.version);
    const rule = c.telegramRule();
    if (rule.loadError !== null) throw telegramRuleUnavailable(rule.loadError);
  }
  return { replay };
}

/** S3's `{why}` for a record the second check could not use. */
function unusableWhy(f: Exclude<SentFinding, { kind: "refused" }>): string {
  switch (f.kind) {
    case "no_record":
      return "no record in its answer";
    case "incomplete":
      return "the record is incomplete";
    case "unreadable":
      return `the record cannot be read: ${f.detail}`;
  }
}

/**
 * NativeClient beforeJobWrite: once the call's client has cancelled, no job line of it is written
 * (callCancelled, code cancelled); a line already written runs to its answer. One place for
 * every car tool, the loops' own checks between requests included.
 */
export function callCancelledCheck(): void {
  const scope = callScope.getStore();
  if (scope === undefined) return;
  if (scope.signal?.aborted === true) throw callCancelled(scope.sentAny);
  scope.sentAny = true;
}

/**
 * The job engine's checkSent (C5): the Mac's own rule judges what the engine says it sent, for
 * every job or jobs answer, ok or not. A finding latches (S2) before it is returned, so nothing
 * more is written to the engine.
 */
export function sentChecker(rule: TelegramRule, macLatch: MacLatch, unlatch: string): NonNullable<NativeClientOptions["checkSent"]> {
  return (a) => {
    // Counted whatever the verdict: a refused frame was sent too.
    const tally = callScope.getStore()?.tally;
    if (tally !== undefined) {
      const frames = sentFrames(a.sent);
      if (frames === null) tally.unreadable++;
      else {
        tally.records++;
        tally.frames += frames.sent.length;
        tally.failed += frames.failed;
        for (const b of frames.sent) framesDigest(tally.hash, b);
      }
    }
    const f = judgeSent(rule, a.sent);
    if (f === null) return null;
    if (f.kind === "refused") {
      macLatch.set({ what: "mac_check", reason: f.reason, ecu: a.ecu, job: a.job, concept: f.concept, frame: f.frame });
      const more = f.frame.length > 64 ? ` … (${f.frame.length} bytes)` : "";
      return sentFrameRefused(`${latchFrame(f.frame)}${more}`, latchConcept(f.concept) ?? "none", f.reason, bridgeStoppedSentence(macLatch, unlatch));
    }
    macLatch.set({ what: "mac", reason: "no_record", ecu: a.ecu, job: a.job });
    return sentRecordUnusable(unusableWhy(f), bridgeStoppedSentence(macLatch, unlatch));
  };
}
