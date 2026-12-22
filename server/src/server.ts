// A cut copy of part of this file is watch/server/src/server.ts (docs/development.md): a change to the shared part is made in both.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { onlyFiles, type EdiabasBackend } from "./backend.js";
import { ApprovalWatch } from "./approvalWatch.js";
import { AuditLog, type AuditSink } from "./audit.js";
import { createPipeline } from "./callPipeline.js";
import { createCarCall } from "./carCall.js";
import { CAR_LOG_FILE, CarLogStore } from "./carLog.js";
import { silentFor } from "./carLogViews.js";
import { CarSession } from "./carSession.js";
import { type Config, type ExpectedModules, type VoltageSource, voltageSourceErrors } from "./config.js";
import { createEngineGuard } from "./engineGuard.js";
import { callCancelledCheck, checkEngineHealth, sentChecker, type EngineChecks } from "./engineHealth.js";
import { type EnginePinCheck, checkEnginePin } from "./enginePin.js";
import { cleanText } from "./errors.js";
import { enginePinLine } from "./format.js";
import { HistoryStore } from "./historyStore.js";
import type { KeepAwake } from "./keepAwake.js";
import { MacLatch, bridgeStoppedSentence, latchedRefusal, requestLostLatchedSentence } from "./macLatch.js";
import type { OdometerOffsets } from "./mileage.js";
import { NativeClient, type NativeHealth, type SpawnFn } from "./nativeClient.js";
import { OBD_NARROW, ObdActions, registerObdTools, type ObdToolDeps } from "./obd/tools.js";
import { createOrderCapture } from "./orderCapture.js";
import { PolicyGuard, fileSha256 } from "./policy.js";
import type { PreflightConfig } from "./preflight.js";
import { SnapshotStore } from "./snapshotStore.js";
import { TelegramRule } from "./telegramRule.js";
import { READ_ONLY, registerTool, type ToolRuntime } from "./toolDef.js";
import { carLogTools } from "./tools/carLog.js";
import { carTools } from "./tools/car.js";
import type { ToolDeps } from "./tools/deps.js";
import { drainTool } from "./tools/drain.js";
import { fileTools } from "./tools/files.js";
import { healthTools } from "./tools/health.js";
import { moduleRunTools } from "./tools/moduleRun.js";
import { historyTools, moduleCheckTool, reportTools } from "./tools/stored.js";
import type { TrendCode } from "./trend.js";
import { VehicleOrderStore } from "./vehicleOrder.js";
import { diskVersion as readDiskVersion } from "./versions.js";

export const SERVER_NAME = "bimmer-bridge";

/** Version from package.json (one level above both src/ and dist/). */
export const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** The server's instructions: the one backend, the engine on this machine. */
export const NATIVE_INSTRUCTIONS = [
  "bimmer-bridge reads BMW diagnostics through its own EDIABAS engine (ediabasd) on this Mac, over the K+DCAN cable to the user's car.",
  "Call bridge_health first and on its own; read its answer before any other tool: it says whether the engine runs and whether the cable is on this Mac and free.",
  "Any WARNING line in it means no read until the user has dealt with it. [frame_refused] ends the session: the bridge is latched until the user clears it.",
  "ediabas_list_ecus and ediabas_describe find ECU and job names: use them, never guess names.",
  "ediabas_read_faults reads fault memory, ediabas_job runs one allowed read job and ediabas_jobs several, ediabas_vehicle_status reads ignition and voltages; battery/KL30 are cable readings.",
  "Everything is read-only: you cannot clear faults, code or flash anything in the car.",
  "Errors start with a code in brackets. Never retry a refusal ([job_not_allowed], [job_needs_review], [job_would_latch], [frame_refused]) or look for another way to do it.",
  "[ediabas_request_lost]: the job may have run; do not repeat it unless the user asks.",
  "If the engine or the cable is unavailable, relay the message's fix rather than retrying.",
  "bridge_logs_list and bridge_logs_read read the engine's audit log, traces and recordings; traces and recordings hold the VIN.",
  "ediabas_fault_text, ediabas_find_jobs, ediabas_trend read files only, no car needed; run ediabas_changes after a car read.",
  "ediabas_sweep (census: true reads the idents in the same pass) and ediabas_census: after ediabas_vehicle_status, repeat until done.",
  "car_log_add records what the user did to the car (a fuse out or in, locked, a drive); it writes a file on this Mac and sends nothing.",
].join(" ");

/** The only logger: stderr. stdout carries MCP protocol messages and nothing else. */
export function stderrLog(message: string): void {
  process.stderr.write(`[bimmer-bridge] ${message}\n`);
}

export interface ServerParts {
  /** Where the ediabas_* tools go: the engine (ediabasd). */
  ediabas: EdiabasBackend;
  /** The engine's health: bridge_health, and the check before every ediabas_* tool. */
  nativeHealth: () => Promise<NativeHealth>;
  /** Native: the engine's pin, as bridge_health's line (enginePin.ts); default none shown. */
  enginePinLine?: (() => string) | undefined;
  /** Native: this Mac's own latch (the engine's onLatch sets it); default a new one. */
  macLatch?: MacLatch | undefined;
  /**
   * A setting that stops the engine (an engine path that is not absolute, an unknown backend, or one
   * left over from the VM backend): every ediabas_* tool reports it as config_error before sending anything.
   */
  backendError?: string | undefined;
  policy: PolicyGuard;
  audit: AuditSink;
  log: (message: string) => void;
  /** The clock (ms since the epoch); default Date.now. */
  now?: (() => number) | undefined;
  /** Extra voltage readings for ediabas_vehicle_status (config.local.json); default none. */
  voltageSources?: VoltageSource[] | undefined;
  /** SHA-256 of this Mac's policy/telegrams.json, compared with the engine's frame gate before every ediabas_* tool; null when unreadable. */
  telegramsSha256?: string | null | undefined;
  /** Native: the command that clears the engine's latch, with the server's own ediabasd and config; default "ediabasd unlatch". */
  unlatchCommand?: string | undefined;
  /** Native: the config file the engine is started with (--config), named when a car tool is refused for its stateDir. */
  engineConfigPath?: string | undefined;
  /**
   * What checkEngineHealth compares with: createAppServer builds it once, for the pre-flight here and
   * the engine's fresh-child check alike. Default: built from the parts above (tests).
   */
  engineChecks?: EngineChecks | undefined;
  /** Held awake while a car session is open; default none. */
  keepAwake?: KeepAwake | undefined;
  /** The previous-read store for the history jobs; default none (nothing stored or compared). */
  history?: HistoryStore | undefined;
  /** Where every full car read of a car session is saved (<dataDir>/sessions); always set, as config always names dataDir. */
  snapshots: SnapshotStore;
  /** The owner's car log (<dataDir>/car-log.json); default one in dataDir. */
  carLog?: CarLogStore | undefined;
  /** Where ediabas_session_report and ediabas_trend save (config capturesDir); always set. */
  capturesDir: string;
  /** The version in the server files on disk now (bridge_health warns when it is not the running one); default re-reads package.json. */
  diskVersion?: (() => string | null) | undefined;
  /** Notes for pinned jobs, keyed by upper-case "ECU:JOB" (config.local.json pinNotes); bridge_health prints them beside the entries. */
  pinNotes?: Record<string, string> | undefined;
  /** Modules that are meant to give no answer (config.local.json expectedSilent); default none. */
  expectedSilent?: { ecu: string; reason: string }[] | undefined;
  /** Module odometer offsets, km module minus dash, by upper-case SGBD (config.local.json odometerOffsets); default none. */
  odometerOffsets?: OdometerOffsets | undefined;
  /** Battery thresholds (config.local.json battery); default none. */
  battery?: { warnBelowVolts?: number | undefined; ignitionOnAmps?: number | undefined; sweepStopBelowVolts?: number | undefined } | undefined;
  /** The modules the car should have (config.local.json expectedModules); default none. */
  expectedModules?: ExpectedModules | undefined;
  /** Codes ediabas_trend gives a column (config.local.json trend.codes); default none. */
  trendCodes?: TrendCode[] | undefined;
  /** Hand-kept labels by upper-case ECU (config.local.json moduleLabels), printed beside the census idents; default none. */
  moduleLabels?: Record<string, string> | undefined;
  /** How the census names the settings file the labels come from (Config.settingsName); default config.local.json. */
  settingsName?: string | undefined;
  /** Options ediabas_module_check answers from the vehicle order (config.local.json optionChecks); default none. */
  optionChecks?: { code: string; label: string }[] | undefined;
  /** A copy of fa.trc on this Mac (config.local.json vehicleOrder.file), read when there is no order read from the car; default none. */
  vehicleOrderFile?: string | undefined;
  /**
   * The module whose C_FA_LESEN read is decoded and kept in <dataDir>/vehicle-order.json
   * (config.local.json vehicleOrder.ecu), compared upper-case; default none (nothing is captured).
   */
  vehicleOrderEcu?: string | undefined;
  /** The data folder (EDIABAS_DATA_DIR, else the style's default): the sweep's state and the fault-history and trend seeds live here. */
  dataDir: string;
  /**
   * Native: the reads would go to the owner's own store (EDIABAS_DATA_DIR or EDIABAS_HISTORY_FILE
   * not set, a capturesDir outside EDIABAS_DATA_DIR, or EDIABAS_AUDIT_LOG not set), so every ediabas_* tool refuses an engine
   * that is a replay build; default false.
   */
  ownerStore?: boolean | undefined;
  /** The pre-flight telegram check's mode and exceptions (config.local.json preflight, preflightExceptions); default enforce, none. */
  preflight?: PreflightConfig | undefined;
  /** The telegram rule the pre-flight judges a job's code with; default policy/telegrams.json. */
  telegramRule?: TelegramRule | undefined;
  /** The Bluetooth OBD reader (config.local.json obdReader): the obd_* tools are registered only when it is set. */
  obd?: ObdToolDeps | undefined;
}

/** Builds the McpServer and registers the tools (tools/, by reach: toolDef.ts). No transport is attached. */
export function buildServer(parts: ServerParts): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: NATIVE_INSTRUCTIONS });
  const { policy, ediabas, nativeHealth, log, snapshots, dataDir } = parts;
  const now = parts.now ?? Date.now;
  // How messages name the settings file: the one in use (an install's bridge.json), else the checkout's.
  const settingsFile = parts.settingsName ?? "config.local.json";
  const carLog = parts.carLog ?? new CarLogStore(join(dataDir, CAR_LOG_FILE), parts.now, log);
  const logEvents = () => {
    try {
      return carLog.events();
    } catch (e) {
      log(`warning: the car log could not be read (${cleanText((e as Error).message, 200)}); the views print without it.`);
      return [];
    }
  };
  const session = new CarSession(parts.now);
  const expectedSilent = parts.expectedSilent ?? [];
  let telegramRule = parts.telegramRule;
  const checks: EngineChecks = parts.engineChecks ?? {
    policySha256: policy.sha256,
    telegramsSha256: parts.telegramsSha256 ?? null,
    ownerStore: parts.ownerStore === true,
    macLatch: parts.macLatch ?? new MacLatch({ now, log }),
    unlatchCommand: parts.unlatchCommand ?? "ediabasd unlatch",
    engineConfigPath: parts.engineConfigPath,
    settingsName: settingsFile,
    telegramRule: () => (telegramRule ??= TelegramRule.load()),
  };
  const preflight: PreflightConfig = parts.preflight ?? { mode: "enforce", exceptions: [] };
  // What tools and the guard get carries no more, when it runs, than its type says: the engine itself goes to CarCall alone.
  const files = onlyFiles(ediabas);
  const guard = createEngineGuard({
    files,
    nativeHealth,
    checks,
    backendError: parts.backendError,
    approvals: new ApprovalWatch("in ediabasd's config on this Mac"),
    preflight,
    snapshots,
    dataDir,
    now,
    log,
  });
  const run = createPipeline({ audit: parts.audit, log, sessionLine: () => session.line(parts.battery?.ignitionOnAmps) });
  const runtime: ToolRuntime = {
    run,
    files,
    fileHealth: (call) => guard.fileHealth(call),
    carCall: (call) => createCarCall({ port: ediabas, policy, guard, session, snapshots, keepAwake: parts.keepAwake }, call),
  };
  const deps: ToolDeps = {
    policy,
    log,
    now,
    settingsFile,
    session: { startedAt: () => session.startedAt(), isCarEcu: (ecu) => session.isCarEcu(ecu), isOfflineDecoder: (ecu) => session.isOfflineDecoder(ecu) },
    snapshots,
    history: parts.history && { store: parts.history, sessionStart: () => session.startedAt(), now, carLog: logEvents },
    carLog,
    logEvents,
    expectedSilent,
    silentNow: () => silentFor(expectedSilent, logEvents(), now()),
    odometerOffsets: parts.odometerOffsets ?? {},
    battery: parts.battery ?? {},
    voltageSources: parts.voltageSources ?? [],
    expectedModules: parts.expectedModules,
    optionChecks: parts.optionChecks,
    moduleLabels: parts.moduleLabels ?? {},
    trendCodes: parts.trendCodes ?? [],
    order: createOrderCapture(parts.vehicleOrderEcu, new VehicleOrderStore(join(dataDir, "vehicle-order.json"), log), now),
    vehicleOrderFile: parts.vehicleOrderFile,
    dataDir,
    capturesDir: parts.capturesDir,
    obdDataDir: parts.obd?.dataDir,
  };
  // In the order tools/list gives them (server/test/data/tools-list.json).
  const tools = [
    ...healthTools({
      observe: (call) => guard.observe(call),
      nativeHealth,
      policy,
      checks,
      preflight,
      settingsFile,
      server: { version: SERVER_VERSION, startedAt: new Date(now()) },
      diskVersion: parts.diskVersion ?? readDiskVersion,
      unlatchCommand: parts.unlatchCommand,
      pinNotes: parts.pinNotes,
      enginePinLine: () => parts.enginePinLine?.() ?? null,
    }),
    ...fileTools({ policy, engineConfigPath: parts.engineConfigPath }),
    ...reportTools(deps, guard.heldMeanings),
    ...carTools(deps, guard.meanings),
    ...moduleRunTools(deps),
    drainTool(deps),
    ...historyTools(deps),
    ...carLogTools(deps),
    moduleCheckTool(deps),
  ];
  for (const t of tools) registerTool(server, t, runtime);
  // The Bluetooth OBD reader: only when config.local.json sets obdReader.
  if (parts.obd !== undefined) registerObdTools(server, (name, body, info) => run({ name, narrow: OBD_NARROW[name] }, body, info), new ObdActions(parts.obd), READ_ONLY);
  return server;
}

export interface AppDeps {
  log: (message: string) => void;
  /** SHA-256 of policy/telegrams.json; default the repo's file (null: unreadable). */
  telegramsSha256?: string | null;
  /** The job policy; default policy/policy.json at the repo root. */
  policy?: PolicyGuard;
  /** The clock (ms since the epoch); default Date.now. */
  now?: () => number;
  /** For tests: how the native backend starts ediabasd. */
  spawnEdiabasd?: SpawnFn;
  /** For tests: how an engine binary is judged against the pin before each start; default checkEnginePin. */
  enginePin?: (binary: string) => EnginePinCheck;
  /** Keeps the Mac awake during a car session; default none. */
  keepAwake?: KeepAwake;
  /** For tests: how the obd_* tools start obdlogd; default a detached node process. */
  spawnObdlogd?: (daemonPath: string, configJson: string) => void;
}

/** A word as a POSIX shell reads it back: as it is when it is safe, else in single quotes. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** Wires config + system access into a ready server. */
export function createAppServer(config: Config, deps: AppDeps): McpServer {
  const log = deps.log;
  const policy = deps.policy ?? PolicyGuard.load();
  if (policy.error) log(`warning: job policy not loaded (${policy.error}); every ediabas_* tool will refuse with policy_unavailable.`);
  for (const e of voltageSourceErrors(config.voltageSources, policy, config.settingsName)) log(`config error: ${e} ediabas_vehicle_status refuses until it is fixed.`);
  const audit = new AuditLog(config.auditLogPath, { warn: log });
  const telegramsSha256 = deps.telegramsSha256 !== undefined ? deps.telegramsSha256 : fileSha256();
  const common = {
    policy,
    audit,
    log,
    now: deps.now,
    voltageSources: config.voltageSources,
    pinNotes: config.pinNotes,
    expectedSilent: config.expectedSilent,
    odometerOffsets: config.odometerOffsets,
    battery: config.battery,
    expectedModules: config.expectedModules,
    dataDir: config.dataDir,
    trendCodes: config.trendCodes,
    moduleLabels: config.moduleLabels,
    settingsName: config.settingsName,
    optionChecks: config.optionChecks,
    vehicleOrderFile: config.vehicleOrder?.file,
    vehicleOrderEcu: config.vehicleOrder?.ecu,
    preflight: { mode: config.preflight, exceptions: config.preflightExceptions },
    telegramsSha256,
    keepAwake: deps.keepAwake,
    history: new HistoryStore(config.historyPath, deps.now, log),
    snapshots: new SnapshotStore(join(config.dataDir, "sessions"), deps.now, log),
    carLog: new CarLogStore(join(config.dataDir, CAR_LOG_FILE), deps.now, log),
    capturesDir: config.capturesDir,
    ownerStore: config.ownerStore,
    obd:
      config.obdReader === undefined
        ? undefined
        : { dataDir: config.dataDir, capturesDir: config.capturesDir, reader: config.obdReader, bleHelperPath: config.obdBleHelperPath, warnBelowVolts: config.battery.warnBelowVolts, auditLogPath: config.auditLogPath, spawn: deps.spawnObdlogd },
  };

  // A config error (an engine path that is not absolute, a setting left over from the VM backend)
  // keeps the tools; no engine starts, and bridge_health and every ediabas_* tool report it.
  // The same binary and config as the child: the config's stateDir decides the folder whose latch
  // unlatch clears. There is a config path unless there is no home (the engine says so).
  const unlatchCommand = config.ediabasdConfig
    ? `${shellQuote(config.ediabasdPath)} --config ${shellQuote(config.ediabasdConfig)} unlatch`
    : `${shellQuote(config.ediabasdPath)} unlatch`;
  const macLatch = new MacLatch({ now: deps.now ?? Date.now, log });
  // One rule for the pre-flight and the second check of what the engine sent.
  const telegramRule = TelegramRule.load();
  // One set of inputs for checkEngineHealth: the pre-flight (buildServer) and the fresh-child check below.
  const engineChecks: EngineChecks = {
    policySha256: policy.sha256,
    telegramsSha256: telegramsSha256 ?? null,
    ownerStore: common.ownerStore === true,
    macLatch,
    unlatchCommand,
    engineConfigPath: config.ediabasdConfig,
    settingsName: config.settingsName,
    telegramRule: () => telegramRule,
  };
  const enginePin = deps.enginePin ?? ((binary: string) => checkEnginePin(binary));
  const verify = (binary: string) => () => {
    const r = enginePin(binary);
    return r.ok ? null : r.message;
  };
  const engine = new NativeClient({
    binary: config.ediabasdPath,
    configPath: config.ediabasdConfig,
    spawn: deps.spawnEdiabasd,
    configError: config.backendError,
    onLatch: (e) => macLatch.set(e),
    latchedHint: () => requestLostLatchedSentence(macLatch, unlatchCommand),
    latched: () => latchedRefusal(null, macLatch, unlatchCommand),
    checkSent: sentChecker(telegramRule, macLatch, unlatchCommand),
    checkStopped: () => bridgeStoppedSentence(macLatch, unlatchCommand),
    verifyBinary: verify(config.ediabasdPath),
    // The pre-flight's own checks, with the same inputs (engineChecks), on a fresh engine before its first job.
    onFreshChild: (h) => void checkEngineHealth(h, engineChecks, true),
    beforeJobWrite: callCancelledCheck,
    log,
  });
  log(config.backendError === undefined ? `backend: native (ediabasd at ${config.ediabasdPath})` : `backend: native, no engine started: ${config.backendError}`);
  const mcp = buildServer({
    ...common,
    ediabas: engine,
    nativeHealth: () => engine.health(),
    unlatchCommand,
    macLatch,
    telegramRule,
    engineChecks,
    enginePinLine: () => enginePinLine(config.ediabasdPath, enginePin(config.ediabasdPath)),
    engineConfigPath: config.ediabasdConfig,
    backendError: config.backendError,
  });
  // The child would otherwise outlive the server and hold the cable until its own timeout. A
  // refusal is written to its latch file when the gate refuses, so the file survives the kill;
  // if that write failed, the latch lived only in the killed process.
  const before = mcp.server.onclose;
  mcp.server.onclose = () => {
    // A throwing earlier callback must not leave the engine running.
    try {
      before?.();
    } finally {
      engine.close();
    }
  };
  return mcp;
}
