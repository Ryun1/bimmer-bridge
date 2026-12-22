// The tool set and behaviour of the native backend, through buildServer with stub backends, and
// createAppServer with a stub engine. Nothing here starts a real ediabasd. Every response is synthetic.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DescribeFileJob, DescribeFileList, FileTable, JobResult, JobsResponse } from "../src/apiTypes.js";
import { StoppedAtWrite, type AtWrite, type EdiabasBackend, type JobRequest } from "../src/backend.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { VIN_NOTE } from "../src/bridgeLogs.js";
import { BridgeError, describeAgentError, engineError } from "../src/errors.js";
import { loadConfig } from "../src/config.js";
import { itemErrorText } from "../src/formatEdiabas.js";
import { REPLAY_NOTICE, REPLAY_WARNING } from "../src/format.js";
import { SnapshotStore } from "../src/snapshotStore.js";
import { VehicleOrderStore } from "../src/vehicleOrder.js";
import type { KeepAwake } from "../src/keepAwake.js";
import type { EnginePinCheck } from "../src/enginePin.js";
import type { NativeHealth, SpawnFn } from "../src/nativeClient.js";
import { FINAL_CODES } from "../src/carLoop.js";
import { TelegramRule } from "../src/telegramRule.js";
import { PolicyGuard, fileSha256 } from "../src/policy.js";
import { NATIVE_INSTRUCTIONS, SERVER_VERSION, buildServer, createAppServer, type ServerParts } from "../src/server.js";
import { ALLOWED_FRAME, agentErr, allowedSent, jobResult, phase2Health, startStubEngine, type StubEngine } from "./stubEngine.js";

const policy = PolicyGuard.load();
/** This checkout's policy/telegrams.json, as createAppServer reads it. */
const TELEGRAMS_SHA = fileSha256()!;
/** The engine's state folder in these tests: writable, as a car tool requires; nothing writes a latch here unless a test says so. */
const STATE_DIR = mkdtempSync(join(tmpdir(), "native-tools-state-"));
afterAll(() => rmSync(STATE_DIR, { recursive: true, force: true }));

function nativeHealth(o: Partial<NativeHealth> = {}, cable: Partial<NativeHealth["cable"]> = {}): NativeHealth {
  return {
    engine: "ediabasd-zig",
    version: SERVER_VERSION,
    kline: "0.1.0",
    ecuPath: "/Users/test/ediabas-ecu/Ecu",
    cable: { state: "free", port: "/dev/cu.usbserial-X", latency: "1ms", holders: [], ...cable },
    policyVersion: policy.version,
    policySha256: policy.sha256,
    gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12), matches: true },
    latch: null,
    approvals: { pinned: 0, ignored: 0, entries: [], hash: "h0" },
    stateDir: STATE_DIR,
    stateDirFrom: "config",
    latchPath: join(STATE_DIR, "latch.json"),
    sentLog: 1,
    ...o,
  };
}

/** The .NET reference engine (reference/reference-engine.sh), the rollback case. */
const netHealth = (o: Partial<NativeHealth> = {}) => nativeHealth({ engine: "ediabasd-net", version: "0.1.0", ...o });

/** A backend that answers every item OKAY, or as `answer` says, and records each runJobs call and each describe. */
class StubBackend implements EdiabasBackend {
  readonly batches: JobRequest[][] = [];
  readonly jobs: string[] = [];
  /** Each runJob request whole, as it was sent. */
  readonly jobBodies: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }[] = [];
  /** When set, answers runJob (after recording it). */
  jobAnswer: ((body: { ecu: string; job: string }) => JobResult) | null = null;
  readonly describes: { ecu: string; job?: string }[] = [];
  ecuLists = 0;
  answer: (items: JobRequest[], call: number) => JobsResponse = (items) => ({
    items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })),
  });

  async listEcus() {
    this.ecuLists++;
    return { ecuPath: "/ecu", count: 1, truncated: false, files: [{ name: "NVE_65", type: "prg" }] };
  }
  async describeJobs(q: { ecu: string }) {
    this.describes.push({ ecu: q.ecu });
    return { ecu: q.ecu, variant: q.ecu, jobCount: 0, jobs: [] };
  }
  async describeJob(q: { ecu: string; job: string }) {
    this.describes.push({ ecu: q.ecu, job: q.job });
    return { ecu: q.ecu, job: q.job, verdict: { allowed: true, rule: "read", review: "none" }, arguments: [], results: [] };
  }
  /** The file reads the pre-flight and the file tools make; the job's code is not given, so nothing is judged. */
  readonly fileReads: string[] = [];
  /** Each job-list read as it was asked (detail included); `fileJobs` answers it. */
  readonly fileListQueries: { ecu: string; detail?: boolean | undefined }[] = [];
  fileJobs: DescribeFileList["jobs"] = [];
  /** The tables a job-list read names. */
  fileTables: string[] = ["FORTTEXTE"];
  /** When set, each of the three file reads throws it (after recording the read). */
  fileError: BridgeError | null = null;
  async describeFileJobs(q: { ecu: string; detail?: boolean | undefined }): Promise<DescribeFileList> {
    this.fileReads.push(`${q.ecu}`);
    this.fileListQueries.push({ ecu: q.ecu, ...(q.detail === undefined ? {} : { detail: q.detail }) });
    if (this.fileError) throw this.fileError;
    return {
      ecu: q.ecu,
      variant: q.ecu,
      file: `${q.ecu}.prg`,
      source: "file",
      info: {},
      jobCount: this.fileJobs.length,
      jobs: this.fileJobs,
      tables: this.fileTables,
      commentsCutOff: null,
    };
  }
  async describeFileJob(q: { ecu: string; job: string }): Promise<DescribeFileJob> {
    this.fileReads.push(`${q.ecu} ${q.job}`);
    if (this.fileError) throw this.fileError;
    return {
      ecu: q.ecu,
      variant: q.ecu,
      file: `${q.ecu}.prg`,
      source: "file",
      job: q.job,
      comment: "c",
      descriptionHash: null,
      verdict: { allowed: true, rule: "read", review: "not_required" },
      arguments: [],
      results: [],
      code: null,
    };
  }
  async describeFileTable(q: { ecu: string; table: string }): Promise<FileTable> {
    this.fileReads.push(`${q.ecu} (table ${q.table})`);
    if (this.fileError) throw this.fileError;
    return { ecu: q.ecu, file: `${q.ecu}.prg`, source: "file", table: q.table, columns: [], rowCount: 0, matched: 0, rows: [], truncated: false };
  }
  /** When set, called as a job request waits its turn (a test moves its clock); then the request's own limits are asked, as NativeClient does. */
  waits: ((first: { ecu: string; job: string }) => void) | null = null;
  private turn(first: { ecu: string; job: string }, atWrite?: AtWrite): void {
    this.waits?.(first);
    const limits = atWrite?.() ?? {};
    if ("stop" in limits) throw new StoppedAtWrite(limits.stop);
  }
  async runJob(body: { ecu: string; job: string; args?: string | undefined; results?: string | undefined; timeoutSeconds?: number | undefined }, atWrite?: AtWrite) {
    this.turn(body, atWrite);
    this.jobs.push(`${body.ecu} ${body.job}`);
    this.jobBodies.push({ ...body });
    if (this.jobAnswer) return this.jobAnswer(body);
    return jobResult(body.ecu, body.job, [{ STAT_WERT: 1 }]) as JobResult;
  }
  async runJobs(items: JobRequest[], _timeoutSeconds?: number, atWrite?: AtWrite) {
    this.turn(items[0]!, atWrite);
    this.batches.push(items.map((i) => ({ ecu: i.ecu, job: i.job })));
    return this.answer(items, this.batches.length);
  }
}

/** Each connect's own data folder, removed after the file's tests. */
const DATA_DIRS: string[] = [];
afterAll(() => {
  for (const d of DATA_DIRS) rmSync(d, { recursive: true, force: true });
});

/**
 * A server on `parts`. The data folder, its sessions store and its captures folder are always
 * there, as createAppServer always gives them (config always names a data folder): a fresh
 * temporary one unless the test passes its own; the captures folder and sessions store are that
 * folder's. `parts` is spread last, so every field it gives (nativeHealth, capturesDir,
 * snapshots, the log, …) replaces the default here.
 */
async function connect(parts: Partial<ServerParts> & Pick<ServerParts, "ediabas">) {
  const dataDir = parts.dataDir ?? mkdtempSync(join(tmpdir(), "native-tools-data-"));
  if (parts.dataDir === undefined) DATA_DIRS.push(dataDir);
  const stores = { dataDir, capturesDir: join(dataDir, "captures"), snapshots: new SnapshotStore(join(dataDir, "sessions")) };
  const server = buildServer({ policy, audit: { record: async () => {} }, log: () => {}, telegramsSha256: TELEGRAMS_SHA, nativeHealth: async () => nativeHealth(), ...stores, ...parts });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
    return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
  };
  return { client, call, instructions: client.getInstructions() };
}

const CAR_LOG_TOOLS = ["car_log_add", "car_log_list", "car_log_remove"];

const EDIABAS_TOOLS = [
  "ediabas_census",
  "ediabas_changes",
  "ediabas_describe",
  "ediabas_drain_read",
  "ediabas_fault_history",
  "ediabas_fault_text",
  "ediabas_find_jobs",
  "ediabas_job",
  "ediabas_jobs",
  "ediabas_list_ecus",
  "ediabas_module_check",
  "ediabas_read_faults",
  "ediabas_session_report",
  "ediabas_sweep",
  "ediabas_trend",
  "ediabas_vehicle_status",
  "ediabas_visit_report",
  "ediabas_watch",
];

describe("tool set by backend", () => {
  it("native registers bridge_health, the two log tools, the ediabas tools and the car log tools, no vm tools", async () => {
    const { client, instructions } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["bridge_health", "bridge_logs_list", "bridge_logs_read", ...CAR_LOG_TOOLS, ...EDIABAS_TOOLS].sort());
    expect(instructions).toBe(NATIVE_INSTRUCTIONS);
    expect(instructions).toContain("bridge_health");
    expect(instructions).not.toContain("vm_");
  });

  it("the native instructions say a WARNING in bridge_health means no read", async () => {
    const { instructions } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    expect(instructions).toContain(
      "Call bridge_health first and on its own; read its answer before any other tool: it says whether the engine runs and whether the cable is on this Mac and free. " +
        "Any WARNING line in it means no read until the user has dealt with it. " +
        "[frame_refused] ends the session: the bridge is latched until the user clears it.",
    );
    expect(instructions?.match(/Call bridge_health first/g)).toHaveLength(1);
    // What was there stays.
    expect(instructions).toContain("Never retry a refusal ([job_not_allowed], [job_needs_review], [job_would_latch], [frame_refused])");
  });

  it("ediabas_describe's parameter hints on native describe the file read and what fromFile: false is for", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const tool = (await client.listTools()).tools.find((t) => t.name === "ediabas_describe")!;
    const props = tool.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.namesOnly!.description).toBe("Only with fromFile: false; job list only: names without descriptions (faster; not screened). Ignored otherwise.");
    expect(props.fromFile!.description).toBe(
      "Default true: read the SGBD file, with what each job sends and the file's tables. false asks the engine's own describe: nothing is sent either way; it is how a group file (.grp) is described, through the variant the car last resolved it to.",
    );
    expect(props.table!.description).toBe("One table of the file (needs fromFile, the default; rows filtered by `filter`, any cell).");
    expect(tool.description).toContain("what each job's code sends");
    expect(tool.description).not.toMatch(/needs the cable|start-up telegrams/);
    // What every tool description carries stays on native too.
    expect(tool.description).toContain("Use it to find job names and arguments; never guess them. Read-only.");
  });

  it("ediabas_find_jobs on native asks the engine for detail and finds a result name", async () => {
    const ediabas = new StubBackend();
    ediabas.fileJobs = [
      { name: "STATUS_X", comment: null, verdict: { allowed: true, rule: "read", review: "none" }, arguments: [], results: [{ name: "STAT_FBD_WERT", type: "int", comment: "" }] },
    ];
    const { call } = await connect({ ediabas, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_find_jobs", { ecus: ["CAS"], terms: ["FBD"] });
    expect(r.isError).toBeFalsy();
    expect(ediabas.fileListQueries.filter((q) => q.detail)).toEqual([{ ecu: "CAS", detail: true }]);
    expect(r.text).toContain("CAS: 1 of 1 jobs match FBD (read from the SGBD file; nothing sent to the car).");
    expect(r.text).toContain("matching results: STAT_FBD_WERT");
    expect(r.text).not.toContain("results not searched");
  });

  it("no tool description on native says the VM, but for naming the VM backend", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    for (const t of (await client.listTools()).tools) expect(t.description ?? "").not.toMatch(/\bVM\b(?! backend)/);
  });
});

describe("bridge_health", () => {
  it("shows engine, version, ecuPath, cable state and latency, and policy version", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const r = await call("bridge_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`ediabasd-zig ${SERVER_VERSION}`);
    expect(r.text).toContain("/Users/test/ediabas-ecu/Ecu");
    expect(r.text).toContain("cable: free (/dev/cu.usbserial-X, latency 1ms)");
    expect(r.text).toContain(`version ${policy.version}`);
  });

  it("names the second check and the pre-flight's mode and exceptions from this server's config (B16)", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth(), preflight: { mode: "warn", exceptions: [{ job: "X", reason: "synthetic" }] } });
    const r = await call("bridge_health");
    expect(r.text.split("\n")).toEqual(expect.arrayContaining(["Second check: on (engine sent log v1).", "Pre-flight: warn (a job it says would latch is still sent, with a warning first); 1 exception (preflightExceptions in config.local.json)."]));
    const rule = TelegramRule.load("/nonexistent/telegrams.json");
    expect(rule.loadError).toMatch(/^[\x20-\x7e]{1,200}$/);
    const bad = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth(), telegramRule: rule });
    expect((await bad.call("bridge_health")).text.split("\n")).toContain(
      `WARNING: this Mac's own telegram rule (policy/telegrams.json) did not load (${rule.loadError}), so every car tool is refused. Put the file back as the checkout has it, then restart Claude.`,
    );
  });

  it("bridge_health on the .NET reference engine answers, with the Note and no WARNING of its own", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => netHealth() });
    const r = await call("bridge_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Note: the engine is ediabasd-net, not the default ediabasd-zig");
    expect(r.text).not.toMatch(/^WARNING/m);
  });

  it("an absurdly long engine field cannot push the gate and latch warnings out", async () => {
    const huge = "x".repeat(100_000);
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: null, frameLength: null };
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () =>
        nativeHealth({ ecuPath: huge, engine: huge, version: huge, kline: huge, gate: { ruleVersion: 2, list: "000000000000", matches: true }, latch }, { port: huge, latency: huge }),
    });
    const r = await call("bridge_health");
    const lines = r.text.split("\n");
    expect(lines.find((l) => l.startsWith("Ecu folder: "))!.length).toBeLessThanOrEqual("Ecu folder: ".length + 200);
    expect(lines.find((l) => l.startsWith("Engine: "))!.length).toBeLessThanOrEqual(700);
    expect(lines.find((l) => l.startsWith("cable: free"))!.length).toBeLessThanOrEqual(500);
    expect(lines.some((l) => l.startsWith("WARNING:") && l.includes("[gate_mismatch]"))).toBe(true);
    expect(lines.some((l) => l.startsWith("WARNING: LATCHED"))).toBe(true);
  });

  it("an absurdly long cable state is cut too", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth({}, { state: "y".repeat(100_000) as never }) });
    const line = (await call("bridge_health")).text.split("\n").find((l) => l.startsWith("cable: "))!;
    expect(line.length).toBeLessThanOrEqual(600);
  });

  it("shows the latch file and a failed config re-read from the engine's health", async () => {
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: null, frameLength: null };
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => nativeHealth({ latch, latchPath: "/Users/o/.local/state/bimmer-bridge/latch.json", approvalsProblem: "/cfg/config.json: config: invalid JSON" }),
    });
    const lines = (await call("bridge_health")).text.split("\n");
    expect(lines.find((l) => l.startsWith("WARNING: LATCHED"))).toMatch(
      /in a terminal\. Do not run it yourself\. The latch file is \/Users\/o\/\.local\/state\/bimmer-bridge\/latch\.json\.$/,
    );
    const warning = lines.findIndex((l) => l.startsWith("WARNING: ediabasd could not re-read its config (/cfg/config.json: config: invalid JSON)."));
    expect(warning).toBeGreaterThan(0);
    expect(lines[warning + 1]).toBe("Approved jobs: 0 pinned, 0 ignored.");
  });

  it("on a cable passed to the VM says absent and how to fix it", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth({}, { state: "absent", port: null, latency: null }) });
    const r = await call("bridge_health");
    expect(r.text).toContain("cable: absent");
    expect(r.text).toMatch(/not on this Mac/);
    expect(r.text).toMatch(/untick it in UTM's USB menu/);
    // The flash check comes before the advice to take the cable back.
    expect(r.text).toContain("not on this Mac. If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable. Only then, if the VM has it, untick it in UTM's USB menu");
  });

  it("an engine that will not start is its error", async () => {
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => {
        throw new BridgeError("engine_unavailable", "no engine");
      },
    });
    const r = await call("bridge_health");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[engine_unavailable\]/);
  });
});

describe("native preflight", () => {
  it("a job whose code sends $31 is job_would_latch on native too: the engine's gate would latch, and nothing is sent", async () => {
    // BEST2 code as preflight.test.ts builds it: move S0, "<83 12 F1 31 2A 01>", then xsend S1, S0. Synthetic.
    const bytes = [0x83, 0x12, 0xf1, 0x31, 0x2a, 0x01];
    const codeBytes = [0x00, 0x18, 0x1c, bytes.length, 0, ...bytes, 0x2a, 0x11, 0x1d, 0x1c, 0x1d, 0x00, 0x01, 0x10, 0x1d, 0x00];
    const backend = new StubBackend();
    backend.describeFileJob = async (q: { ecu: string; job: string }) =>
      ({ ecu: q.ecu, variant: q.ecu, job: q.job, verdict: { allowed: true, rule: "read", review: "none" }, arguments: [], results: [], file: "x.prg", source: "file", code: Buffer.from(codeBytes).toString("base64") }) as unknown as DescribeFileJob;
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_would_latch\]/);
    expect(r.text).toContain("sends $31 2A");
    expect(r.text).toContain("The engine's frame gate would refuse this request and latch until the owner clears it (ediabasd unlatch).");
    expect(r.text).not.toContain("agent");
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
  });

  it("a different policy SHA refuses with policy_mismatch and sends nothing", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ policySha256: "0".repeat(64) }) });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[policy_mismatch\] The engine's \(ediabasd-zig\) job policy \(sha256 000000000000\) differs/);
    // Native has no VM agent: the fix is the engine's, not the Update line's.
    expect(r.text).toContain("rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q)");
    expect(r.text).not.toMatch(/agent|Update line|vm_health/);
    expect(backend.jobs).toEqual([]);
  });

  it.each([["absent", undefined], ["null", null], ["empty", ""]])("an engine that reports no policy hash (%s) refuses every ediabas_* tool with policy_mismatch and sends nothing (B14)", async (_what, sha) => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ policySha256: sha }) });
    const want =
      `[policy_mismatch] The engine (ediabasd-zig ${SERVER_VERSION}) reports no job policy hash, so this Mac cannot check that it carries the same policy/policy.json as this Mac ` +
      "(an engine whose built-in policy did not load reports none). Nothing was sent. " +
      "Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q); do not retry.";
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toBe(want);
    expect((await call("ediabas_list_ecus")).text).toBe(want);
    expect(backend.jobs).toEqual([]);
  });

  describe("a car tool needs the engine's state folder to come from its config", () => {
    const fromEnvironment = (cable: Partial<NativeHealth["cable"]> = {}) =>
      nativeHealth({ stateDir: "/Users/test/.local/state/bimmer-bridge", stateDirFrom: "environment" }, cable);
    const REFUSAL =
      "[config_error] The engine's state folder (/Users/test/.local/state/bimmer-bridge) comes from the environment, not from its config, " +
      "so a run from a terminal with other settings would keep another latch for the same cable. Nothing was sent. " +
      'Tell the user to add "stateDir": "/Users/test/.local/state/bimmer-bridge" to /m2/e.json and restart Claude (the engine reads stateDir only when it starts), then try again.';

    it("ediabas_job with the state folder from the environment is config_error, and no job is sent", async () => {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => fromEnvironment(), engineConfigPath: "/m2/e.json" });
      const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(REFUSAL);
      expect(backend.jobs).toEqual([]);
      expect(backend.batches).toEqual([]);
    });

    it("an engine older than stateDir (no stateDirFrom) is told to be rebuilt first, since it would refuse the key", async () => {
      const backend = new StubBackend();
      const { call } = await connect({
        ediabas: backend,
        nativeHealth: async () => nativeHealth({ stateDir: "/Users/test/.local/state/bimmer-bridge", stateDirFrom: undefined }),
        engineConfigPath: "/m2/e.json",
      });
      const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        `[config_error] This engine (ediabasd-zig ${SERVER_VERSION}) is older than the stateDir key: it would refuse that key as unknown and not start. Nothing was sent. ` +
          "Tell the user to rebuild every engine that reads /m2/e.json (the .NET engine with DOTNET_ROOT=/opt/homebrew/opt/dotnet@10/libexec /opt/homebrew/opt/dotnet@10/bin/dotnet build -c Release reference/engine/ediabasd-net, the Zig engine by rebuilding or reinstalling the bridge, from a source checkout with scripts/update-mac.sh; " +
          'docs/development.md, "Running the bridge from a checkout"), then add "stateDir": "/Users/test/.local/state/bimmer-bridge" to /m2/e.json and restart Claude.',
      );
      expect(r.text).not.toContain("comes from the environment");
      expect(backend.batches).toEqual([]);
    });

    it("an older engine with no state folder is named without one", async () => {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ stateDir: null, stateDirFrom: undefined }), engineConfigPath: "/m2/e.json" });
      const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      expect(r.text).toMatch(/^\[config_error\] This engine \(ediabasd-zig \d+\.\d+\.\d+\) is older than the stateDir key/);
      expect(r.text).toContain('then add "stateDir" (an absolute folder for its latch) to /m2/e.json and restart Claude.');
      expect(r.text).not.toContain("(none)");
      expect(backend.jobs).toEqual([]);
    });

    it("every car tool refuses; the file tools and the describe tools still answer", async () => {
      const backend = new StubBackend();
      const dataDir = mkdtempSync(join(tmpdir(), "state-from-env-"));
      onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
      const { call } = await connect({
        ediabas: backend,
        nativeHealth: async () => fromEnvironment(),
        engineConfigPath: "/m2/e.json",
        // What the sweep and census check before their pre-flight, so they reach it.
        dataDir,
        battery: { sweepStopBelowVolts: 11.5 },
        expectedModules: { always: ["NVE_65"], byOption: {} },
      });
      for (const [tool, args] of [
        ["ediabas_vehicle_status", {}],
        ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
        ["ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 1 }],
        ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
        ["ediabas_read_faults", { ecus: ["NVE_65"] }],
        ["ediabas_sweep", {}],
        ["ediabas_census", {}],
      ] as [string, Record<string, unknown>][]) {
        const r = await call(tool, args);
        expect(r.text, tool).toBe(REFUSAL);
      }
      expect(backend.jobs).toEqual([]);
      expect(backend.batches).toEqual([]);
      for (const [tool, args] of [
        ["ediabas_list_ecus", {}],
        ["ediabas_describe", { ecu: "NVE_65" }],
        ["ediabas_fault_text", { lookups: [{ ecu: "NVE_65", codes: ["944E"] }] }],
        ["ediabas_find_jobs", { ecus: ["NVE_65"], terms: ["STATUS"] }],
      ] as [string, Record<string, unknown>][]) {
        const r = await call(tool, args);
        expect(r.text, tool).not.toContain("state folder");
        expect(r.isError, tool).toBeFalsy();
      }
    });

    it("a replay build runs with its state folder from the environment", async () => {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => fromEnvironment({ state: "replay" }), engineConfigPath: "/m2/e.json" });
      const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      expect(r.isError).toBeFalsy();
      expect(backend.jobs.length + backend.batches.length).toBe(1);
    });
  });

  /** One call of each ediabas_* tool, with arguments that pass the policy. */
  const EVERY_TOOL: [string, Record<string, unknown>][] = [
    ["ediabas_list_ecus", {}],
    ["ediabas_describe", { ecu: "NVE_65" }],
    ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
    ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
    ["ediabas_read_faults", { ecus: ["NVE_65"] }],
    ["ediabas_vehicle_status", {}],
  ];

  /** Every ediabas_* tool refuses with gate_mismatch, and the backend is asked nothing. */
  async function expectGateMismatchEverywhere(parts: Partial<ServerParts>) {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, ...parts });
    for (const [tool, args] of EVERY_TOOL) {
      const r = await call(tool, args);
      expect(r.text, tool).toMatch(/\[gate_mismatch\] The engine's frame gate \(list /);
      expect(r.text, tool).toContain("Nothing was sent. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude. Do not retry.");
    }
    expect(backend.ecuLists).toBe(0);
    expect(backend.describes).toEqual([]);
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
    return call;
  }

  it("a gate list that is not the Mac's refuses every ediabas_* tool with gate_mismatch and sends nothing", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[gate_mismatch\]/);
    expect(r.text).toContain(
      `The engine's frame gate (list 000000000000) is not built from this Mac's policy/telegrams.json (list ${TELEGRAMS_SHA.slice(0, 12)}). ` +
        "Nothing was sent. Rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude. Do not retry.",
    );
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
  });

  it("an engine that reports no gate is a gate_mismatch", async () => {
    const { gate: _gate, ...old } = nativeHealth();
    const call = await expectGateMismatchEverywhere({ nativeHealth: async () => old });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toContain("(list not reported)");
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: null, list: null, matches: false } }) });
  });

  it("a gate whose own check fails is a gate_mismatch, even with the Mac's list", async () => {
    await expectGateMismatchEverywhere({ nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12), matches: false } }) });
  });

  it("a Mac that cannot read its own policy/telegrams.json is a gate_mismatch", async () => {
    const call = await expectGateMismatchEverywhere({ telegramsSha256: null, nativeHealth: async () => nativeHealth() });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toContain("(list unreadable)");
  });

  it("the gate's list is compared without regard to case", async () => {
    const backend = new StubBackend();
    const { call } = await connect({
      ediabas: backend,
      telegramsSha256: TELEGRAMS_SHA.toUpperCase(),
      nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: TELEGRAMS_SHA.slice(0, 12).toUpperCase(), matches: true } }),
    });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(backend.jobs).toEqual(["NVE_65 IDENT"]);
  });

  it("a policy mismatch is reported before a gate mismatch", async () => {
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => nativeHealth({ policySha256: "0".repeat(64), gate: { ruleVersion: 2, list: "000000000000", matches: true } }),
    });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toMatch(/^\[policy_mismatch\]/);
  });

  it("bridge_health still answers when the gate is not this checkout's", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth({ gate: { ruleVersion: 2, list: "000000000000", matches: true } }) });
    const r = await call("bridge_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`Frame gate: rule v2, list 000000000000; Mac list ${TELEGRAMS_SHA.slice(0, 12)}.`);
    expect(r.text).toContain("every ediabas_* tool refuses with [gate_mismatch]");
  });

  it("a change to reviewedJobs between two calls is announced once", async () => {
    const backend = new StubBackend();
    const hashes = ["h0", "h1", "h1"];
    let n = 0;
    const { call } = await connect({
      ediabas: backend,
      nativeHealth: async () => nativeHealth({ approvals: { pinned: 1, ignored: 0, entries: ["NVE_65:IDENT@b8ae0dd9d242"], hash: hashes[n++]! } }),
    });
    const first = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const second = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const third = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(first.text).not.toContain("[approvals changed]");
    expect(second.text).toMatch(
      /^\[approvals changed\] reviewedJobs in ediabasd's config on this Mac changed since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}: added none; removed none; now 1 pinned\. Only the owner should change it\.$/m,
    );
    expect(third.text).not.toContain("[approvals changed]");
    expect(backend.jobs).toHaveLength(3);
  });

  it("bridge_health announces a change to reviewedJobs, as vm_health does", async () => {
    const hashes = ["h0", "h1", "h1"];
    let n = 0;
    const { call } = await connect({
      ediabas: new StubBackend(),
      nativeHealth: async () => nativeHealth({ approvals: { pinned: 1, ignored: 0, entries: ["NVE_65:IDENT@b8ae0dd9d242"], hash: hashes[n++]! } }),
    });
    expect((await call("bridge_health")).text).not.toContain("[approvals changed]");
    const second = await call("bridge_health");
    expect(second.text).toMatch(/^\[approvals changed\] reviewedJobs in ediabasd's config on this Mac changed since \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}: added none; removed none; now 1 pinned\./);
    expect(second.text).toContain("Frame gate:");
    expect((await call("bridge_health")).text).not.toContain("[approvals changed]");
  });

  it("a matching policy runs the job", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(backend.jobs).toEqual(["NVE_65 IDENT"]);
  });
});

describe("ediabas_describe on native", () => {
  const FS_LESEN: DescribeFileList["jobs"][number] = { name: "FS_LESEN", comment: "x", verdict: { allowed: true, rule: "allow.global", review: "not_required" }, code: null };

  it("by default reads the file through the engine: sends lines, the tables, and no word of the VM", async () => {
    for (const fromFile of [undefined, true]) {
      const backend = new StubBackend();
      backend.fileJobs = [FS_LESEN];
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
      const r = await call("ediabas_describe", { ecu: "NVE_65", ...(fromFile === undefined ? {} : { fromFile }) });
      expect(r.isError).toBeFalsy();
      expect(backend.fileReads).toEqual(["NVE_65"]);
      expect(backend.describes).toEqual([]);
      expect(r.text).toContain("(read from the SGBD file NVE_65.prg by the engine on this Mac; nothing was sent to the car)");
      expect(r.text).toContain("(sends: from each job's code by the bridge's analyser");
      const lines = r.text.split("\n");
      const job = lines.findIndex((l) => l.includes("FS_LESEN"));
      expect(job).toBeGreaterThan(0);
      expect(lines[job + 1]).toMatch(/^ {4}(! )?sends/);
      expect(r.text).toContain("Tables (read one with table): FORTTEXTE");
      expect(r.text).not.toMatch(/\bVM\b/);
    }
  });

  it("table reads one table of the file", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", table: "FORTTEXTE" });
    expect(r.isError).toBeFalsy();
    expect(backend.fileReads).toEqual(["NVE_65 (table FORTTEXTE)"]);
    expect(r.text.split("\n")[1]).toBe("(read from the SGBD file NVE_65.prg by the engine on this Mac; nothing was sent to the car)");
  });

  it("table with a job or fromFile: false is refused, without naming the VM", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", table: "FORTTEXTE", fromFile: false });
    expect(r.text).toBe("[invalid_arguments] `table` reads the SGBD file: it needs fromFile (the default) and no `job`. Nothing was sent.");
    expect(backend.fileReads).toEqual([]);
  });

  it("fromFile: false asks the engine's describe, and namesOnly applies there", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", fromFile: false, namesOnly: true });
    expect(backend.describes).toEqual([{ ecu: "NVE_65" }]);
    expect(backend.fileReads).toEqual([]);
    expect(r.text).toContain("(names only: not screened, verdicts by name)");
  });

  it("a group file on the default path is described through the engine's describe, and says so", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "D_MOTOR" });
    expect(r.isError).toBeFalsy();
    expect(backend.describes).toEqual([{ ecu: "D_MOTOR" }]);
    expect(r.text.split("\n")[1]).toBe("(a group file: described through the variant the car last resolved it to; no sends lines)");
    expect(r.text).not.toMatch(/\bVM\b/);
  });

  it("a group file with job on the default path is described through the engine's describe too", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "D_MOTOR", job: "FS_LESEN" });
    expect(r.isError).toBeFalsy();
    expect(backend.describes).toEqual([{ ecu: "D_MOTOR", job: "FS_LESEN" }]);
    expect(r.text.split("\n")[1]).toBe("(a group file: described through the variant the car last resolved it to; no sends lines)");
    expect(r.text).not.toMatch(/\bVM\b/);
  });

  it("namesOnly on a group file applies, as on fromFile: false: the group line, then the names-only line", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "D_MOTOR", namesOnly: true });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n").slice(1, 3)).toEqual([
      "(a group file: described through the variant the car last resolved it to; no sends lines)",
      "(names only: not screened, verdicts by name)",
    ]);
  });

  it("a group file with no cached variant is needs_car, as before", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
    backend.describeJobs = async () => {
      throw engineError("needs_car", "no variant", {});
    };
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    expect((await call("ediabas_describe", { ecu: "D_MOTOR" })).text).toMatch(/^\[needs_car\]/);
  });

  it("a file that cannot be read for another reason is its own error, asked once", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "bad", { ecu: "X", reason: "not an SGBD file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    expect((await call("ediabas_describe", { ecu: "X" })).text).toMatch(/^\[sgbd_unreadable\]/);
    expect(backend.describes).toEqual([]);
  });

  it("table on a group file says why, without sending the reader to the VM or to fromFile: false", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "D_MOTOR", table: "FORTTEXTE" });
    expect(r.text).toContain("D_MOTOR is a group file: the car decides which SGBD it stands for, so it has no tables of its own.");
    expect(r.text).not.toMatch(/fromFile: false|EDIABAS, at the car|\bVM\b/);
    expect(backend.describes).toEqual([]);
  });

  it("a job that needs review, read from the file, names ediabasd's config for the approval, not the VM's", async () => {
    const backend = new StubBackend();
    backend.describeFileJob = async (q) => ({ ecu: q.ecu, variant: q.ecu, file: `${q.ecu}.prg`, source: "file", job: q.job, comment: "c", descriptionHash: "3f1c0a9b2d4e", verdict: { allowed: true, rule: "allow.global", review: "needs_review" }, arguments: [], results: [], code: null }) as never;
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_describe", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.text).toContain('adds "NVE_65:STATUS_X@3f1c0a9b2d4e" to reviewedJobs in ediabasd\'s config on this Mac');
    expect(r.text).not.toContain("ProgramData");
  });
});

describe("ediabas_fault_text on native", () => {
  it("a group name, which the engine cannot read as a file, is looked up in its .prg candidates", async () => {
    const backend = new StubBackend();
    backend.listEcus = async () => ({ ecuPath: "/ecu", count: 1, truncated: false, files: [{ name: "D_MOTOR", type: "grp" }, { name: "D_MOTOR_A", type: "prg" }] });
    backend.describeFileTable = async (q: { ecu: string; table: string }) => {
      backend.fileReads.push(`${q.ecu} (table ${q.table})`);
      if (q.ecu === "D_MOTOR") throw engineError("sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" });
      return { ecu: q.ecu, file: `${q.ecu}.prg`, source: "file", table: q.table, columns: ["ORT", "ORTTEXT"], rowCount: 1, matched: 1, rows: [["0x0010", "synthetic text"]], truncated: false };
    };
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_fault_text", { lookups: [{ ecu: "D_MOTOR", codes: ["0010"] }] });
    expect(r.isError).toBeFalsy();
    expect(backend.fileReads).toContain("D_MOTOR_A (table FORTTEXTE)");
    expect(r.text).toContain("candidate for D_MOTOR; the car picks the variant");
    expect(r.text).toContain("0010  synthetic text");
    expect(r.text).toContain("D_MOTOR_A.prg, FORTTEXTE (read from the SGBD file by the engine on this Mac; nothing sent to the car; candidate for D_MOTOR; the car picks the variant):");
    expect(r.text).not.toMatch(/\bVM\b/);
  });
});

describe("what the model is told on native", () => {
  /** ediabas_job on a server whose engine answers the job with this error, as NativeClient builds it. */
  async function jobError(code: string, message: string | undefined, details?: unknown) {
    const backend = new StubBackend();
    backend.runJob = async () => {
      throw engineError(code, message, details, true);
    };
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    return r.text.split("\n\n")[0]!;
  }

  const REFUSED =
    "The cable layer's frame gate refused a telegram that could write to the car or reconfigure the cable. Nothing more was sent, and the bridge has stopped: " +
    'every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. ' +
    "Do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows. Do not run it yourself.";

  it("frame_refused says the bridge has stopped and that earlier jobs may have run", async () => {
    const details = { what: "send", reason: "service", concept: "6", frame: "83 57 F1 2E 01 02 2D", latched: false };
    expect(await jobError("frame_refused", "frame gate refused a send (service)", details)).toBe(`[frame_refused] ${REFUSED}`);
    // An engine that leaves latched out means the same.
    const { latched: _l, ...older } = details;
    expect(await jobError("frame_refused", "frame gate refused a send (service)", older)).toBe(`[frame_refused] ${REFUSED}`);
  });

  it("a not_recorded refusal that did not latch before says the cable layer could not record a send, not that the gate refused a telegram (M6)", async () => {
    // As both engines answer the first one (error_map.zig failure, EdiabasErrorMap.Failure): code 9005 and libkline's reason
    // at the end of errorText (engine_runner.zig end(), NativeEdiabasApi.WithReason); what and reason come only with a latch.
    const details = { errorCode: 9005, errorText: "IFH-0003 (libkline: not_recorded)" };
    const said = "The cable layer refused a telegram that could write to the car or reconfigure the cable; nothing more was sent in this request. (EDIABAS error 9005: IFH-0003 (libkline: not_recorded))";
    expect(await jobError("frame_refused", said, details)).toBe(
      "[frame_refused] The cable layer could not record a send, so it refused it (not_recorded). Nothing more was sent, and the bridge has stopped: " +
        'every job is now refused until the owner runs "ediabasd unlatch" in a terminal. Earlier jobs in this request may already have run. ' +
        "Do not retry, and do not look for another job, ECU or tool; tell the user it was refused and what bridge_health shows. Do not run it yourself.",
    );
  });

  it("a latched frame_refused says not to retry", async () => {
    const said =
      'The bridge stopped using the cable at 2026-12-01T10:00:00Z: the frame gate refused a send during NVE_65 STATUS_X. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.';
    const details = { what: "send", reason: "service", concept: null, frame: null, latched: true };
    expect(await jobError("frame_refused", said, details)).toBe(
      `[frame_refused] ${said} Do not retry. Tell the user; only they can clear it. bridge_health shows the exact command. Do not run it yourself.`,
    );
    // The engine's text is cleaned and cut like any other.
    const t = await jobError("frame_refused", `bad\u0007\ntext ${"z".repeat(5000)}`, details);
    expect(t).toMatch(/^\[frame_refused\] bad text z+… Do not retry\. Tell the user; only they can clear it\. bridge_health shows the exact command\. Do not run it yourself\.$/);
    expect(t.length).toBeLessThan(700);
  });

  it("variant_changed says to run the same call once more", async () => {
    const said = "The group D_MOTOR is now variant N62_TUE2, not N62_TUE; the job was not run. Run the same call once more.";
    expect(await jobError("variant_changed", said, { group: "D_MOTOR" })).toBe(`[variant_changed] ${said} This is not a refusal: run the same call once more.`);
  });

  // The engine sends variant_changed per item (error number 9008), not as a whole-request failure.
  const LONG_VARIANT =
    `The group D_MOTOR is now variant N62_TUE2, not N62_TUE ${"(detail) ".repeat(80)}; the job was not run. Run the same call once more.`;
  const variantItem = { ok: false, result: null, error: { code: "variant_changed", message: LONG_VARIANT, details: { errorCode: 9008 } } };
  // A batch's other jobs ran: the item never says to send the call again.
  const VARIANT_END =
    "This is not a refusal. The call's other jobs are not affected and are shown: do not send the whole call again. If this job's result is still needed, ask for it once more on its own (this ECU only).";

  it("a variant_changed item in ediabas_jobs says not to send the call again, and the other items still show", async () => {
    const backend = new StubBackend();
    backend.answer = (items) => ({
      items: items.map((i) => (i.ecu === "D_MOTOR" ? variantItem : { ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })),
    });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "D_MOTOR", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }] });
    const line = r.text.split("\n").find((l) => l.includes("[variant_changed]"))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/same call/i);
    expect(line).toContain("The group D_MOTOR is now variant N62_TUE2");
    expect(line.endsWith(`… ${VARIANT_END}`)).toBe(true);
    expect(r.text).toMatch(/NVE_65 IDENT[\s\S]*STAT_WERT/);
    expect(r.text).toMatch(/CAS IDENT[\s\S]*STAT_WERT/);
  });

  it("a variant_changed item in ediabas_read_faults says not to send the call again, and the other ECUs still show", async () => {
    const backend = new StubBackend();
    backend.answer = (items) => ({
      items: items.map((i) => (i.ecu === "D_MOTOR" ? variantItem : { ok: true, result: jobResult(i.ecu, i.job, []) as JobResult })),
    });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "D_MOTOR"] });
    const line = r.text.split("\n").find((l) => l.includes("[variant_changed]"))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/same call/i);
    expect(line.endsWith(`… ${VARIANT_END}`)).toBe(true);
    expect(r.text).toContain("NVE_65");
    expect(backend.batches.flat().map((i) => i.ecu)).toEqual(expect.arrayContaining(["NVE_65", "D_MOTOR"]));
  });

  it("the tools that send jobs are not idempotent, so a client does not send one again by itself; on native ediabas_describe sends nothing and is", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const sends = ["ediabas_census", "ediabas_drain_read", "ediabas_job", "ediabas_jobs", "ediabas_read_faults", "ediabas_sweep", "ediabas_vehicle_status", "ediabas_watch"];
    // car_log_add and car_log_remove write the Mac's car log file: not read-only and not idempotent, though nothing is sent.
    const writes = ["car_log_add", "car_log_remove"];
    for (const t of (await client.listTools()).tools) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: !writes.includes(t.name), destructiveHint: false, openWorldHint: false, idempotentHint: !sends.includes(t.name) && !writes.includes(t.name) });
    }
  });

  it("sgbd_unreadable on native says the engine could not read the file", async () => {
    const backend = new StubBackend();
    backend.fileError = engineError("sgbd_unreadable", "not an SGBD", { ecu: "NVE_65", reason: "not an EDIABAS object file" });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    expect((await call("ediabas_describe", { ecu: "NVE_65" })).text).toBe(
      "[sgbd_unreadable] The engine could not read NVE_65's SGBD file (not an EDIABAS object file). Nothing was sent. Tell the user; do not retry.",
    );
    expect(describeAgentError("sgbd_unreadable", "x", { ecu: "NVE_65", reason: "not an EDIABAS object file" })).toBe(
      "The engine could not read NVE_65's SGBD file (not an EDIABAS object file). Nothing was sent. Tell the user; do not retry.",
    );
  });

  it("telegram_check_unavailable on native says to rebuild or reinstall the bridge", async () => {
    const said = "The engine's libkline is not the one it was built with; nothing was sent.";
    expect(await jobError("telegram_check_unavailable", said, { reason: "gate_mismatch" })).toBe(
      `[telegram_check_unavailable] ${said} Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q); nothing can be read until then.`,
    );
  });

  it("the approval line on native, through the engine's describe (fromFile: false), names ediabasd's config, not the VM's", async () => {
    const backend = new StubBackend();
    backend.describeJob = async (q: { ecu: string; job: string }) => ({
      ecu: q.ecu,
      job: q.job,
      comment: "Liest Status",
      descriptionHash: "0123456789ab",
      verdict: { allowed: true, rule: "allow.pattern", review: "needs_review" },
      arguments: [],
      results: [],
    });
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth(), engineConfigPath: "/xdg/bimmer-bridge/config.json" });
    const r = await call("ediabas_describe", { ecu: "NVE_65", job: "STATUS_X", fromFile: false });
    expect(r.text).toContain(
      'To approve this job as it is described now, the user adds "NVE_65:STATUS_X@0123456789ab" to reviewedJobs in ediabasd\'s config on this Mac ' +
        "(bridge_health shows the Ecu folder; the config is /xdg/bimmer-bridge/config.json). No restart needed.",
    );
    expect(r.text).not.toContain("ProgramData");
  });
});

describe("error texts on native name the engine, the cable on this Mac and bridge_health", () => {
  /** Words that send the reader to the VM backend. */
  const VM_WORDS = /\bVM\b|\bUTM\b|vm_health|\bvm_[a-z_]+|\bthe agent\b|\bagent's\b|\bWindows\b/i;
  const IGNITION =
    "Ask the user whether the ignition is on: ediabas_vehicle_status shows the car is awake only through a configured voltage source (its battery and KL30 readings come from the cable).";
  const ECU_OR_CAR = "Otherwise the ECU did not answer (ignition off, cable not plugged into the car, or that ECU is not fitted). ";

  // Every code the native engines answer for a request the ediabas_* tools send, with details as they give them.
  const NATIVE_CASES: [string, string | undefined, unknown][] = [
    ["bad_request", "unknown param", { parameter: "foo" }],
    ["job_not_allowed", "refused", { ecu: "NVE_65", job: "STEUERN_X", rule: "deny.ecuJob" }],
    ["job_needs_review", "review", { ecu: "NVE_65", job: "STATUS_X", description: "Steuern", matched: ["steuern"] }],
    ["job_needs_review", "review", { ecu: "NVE_65", job: "STATUS_X", description: "" }],
    ["job_needs_review", "review", { ecu: "NVE_65", job: "STATUS_X", description: null, matched: [], screenDiffers: true }],
    ["ecu_not_found", "no such file", { ecu: "NVE_66" }],
    ["job_not_found", "no such job", { ecu: "NVE_65", job: "X" }],
    ["table_not_found", "no such table", { ecu: "NVE_65", job: "T" }],
    ["sgbd_unreadable", "unreadable", { ecu: "NVE_65", reason: "the file could not be read" }],
    ["sgbd_unreadable", "group", { ecu: "D_MOTOR", reason: "group_file" }],
    ["cable_in_use", "screen (pid 4242) has the cable open; close it first.", { errorCode: 9002, errorText: "locked" }],
    ["ediabas_error", "x", { errorCode: 12, errorText: "IFH-0002: NO RESPONSE FROM INTERFACE" }],
    ["ediabas_error", "x", { errorCode: 13, errorText: "IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED" }],
    ["ediabas_error", "x", { errorCode: 16, errorText: "IFH-0006: COMMAND NOT ACCEPTED" }],
    ["ediabas_error", "x", { errorCode: 48, errorText: "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED" }],
    ["ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }],
    ["ediabas_error", "x", { errorCode: 9007, errorText: "echo_mismatch" }],
    ["ediabas_unavailable", "The Ecu folder cannot be read.", { reason: "Ecu folder cannot be read" }],
    ["ediabas_unavailable", "EDIABAS cannot be used: x", { reason: "apiInit failed (error 20: IFH-0010)" }],
    ["ediabas_unavailable", "no interpreter", { reason: "no_interpreter" }],
    ["job_timeout", "timeout", { timeoutSeconds: 30 }],
    ["not_run", "The request reached its 60 s limit before IDENT started.", null],
    ["not_run", undefined, null],
    ["needs_car", "needs car", null],
    ["variant_changed", "The group D_MOTOR is now variant N62_TUE2, not N62_TUE.", { errorCode: 9008 }],
    ["frame_refused", "refused", { errorCode: 9005, errorText: "gate_refused" }],
    ["frame_refused", "latched", { latched: true }],
    ["telegram_check_unavailable", "gate", { reason: "gate_mismatch" }],
    ["cable_unsupported", "not ftdi", { errorCode: 9003 }],
    ["cable_permission", "permission", { errorCode: 9004 }],
    ["policy_unavailable", "The job policy refuses this job (rule policy_unavailable).", { rule: "policy_unavailable" }],
    ["internal_error", "ediabasd failed while handling the request; see its stderr.", null],
  ];

  it.each(NATIVE_CASES)("%s (%s) names nothing of the VM, for a whole request and for an item", (code, message, details) => {
    const whole = engineError(code, message, details, true).message;
    expect(whole).not.toMatch(VM_WORDS);
    expect(itemErrorText({ code, message: message ?? "", details, text: whole })).toBe(`[${code}] ${whole}`);
  });

  it("engineError keeps the engine's details", () => {
    expect(engineError("sgbd_unreadable", "x", { ecu: "A", reason: "group_file" }).details).toEqual({ ecu: "A", reason: "group_file" });
    expect(engineError("no_such_code", "x", { ecu: "A" }).details).toEqual({ ecu: "A" });
  });

  it("cable_not_found on native says the cable is not on this Mac, and the VM may hold it", () => {
    expect(engineError("cable_not_found", "No K+DCAN cable was found.", { errorCode: 9001, errorText: "no_device" }).message).toBe(
      "No K+DCAN cable is attached to this Mac. If the Windows VM may have the cable, first ask the user whether a tool there (WinKFP, NCS Expert) is flashing or coding with it: if so, or if the user is not sure, the cable and the VM are left alone until it has finished, as interrupting a flash can leave a module unusable. " +
        "Only then, if the VM has it, ask the user to untick it in UTM's USB menu so the Mac gets it back; if not, to plug it in. " +
        "Run bridge_health to check (it says absent until then). Do not retry until the user says it is connected.",
    );
  });

  it("ediabas_unavailable says the engine could not start EDIABAS and to run bridge_health", () => {
    expect(engineError("ediabas_unavailable", "The Ecu folder cannot be read.", { reason: "Ecu folder cannot be read" }).message).toBe(
      "The native engine (ediabasd) could not start EDIABAS (Ecu folder cannot be read). Run bridge_health to see the engine, its Ecu folder and the cable; " +
        "the user may need to check ecuPath in ediabasd's config. Do not retry in a loop.",
    );
    expect(engineError("ediabas_unavailable", undefined, null).message).toBe(
      "The native engine (ediabasd) could not start EDIABAS. Run bridge_health to see the engine, its Ecu folder and the cable; " +
        "the user may need to check ecuPath in ediabasd's config. Do not retry in a loop.",
    );
  });

  it("ediabas_unavailable for no_interpreter says to rebuild or reinstall the bridge, and names no other engine", () => {
    const text = engineError("ediabas_unavailable", "x", { reason: "no_interpreter" }, true).message;
    expect(text).toBe("The engine that answered runs no jobs (no_interpreter): it is a Zig ediabasd built before it could run them. Nothing was sent. The user rebuilds or reinstalls the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restarts Claude (Cmd+Q). Tell the user; do not retry.");
  });

  it("ecu_not_found names the engine's Ecu folder", () => {
    expect(engineError("ecu_not_found", "x", { ecu: "NVE_66" }).message).toBe(
      "There is no SGBD or group file named NVE_66 in the engine's Ecu folder (bridge_health shows which folder). Use ediabas_list_ecus to find the right name; never guess names.",
    );
  });

  it("not_run passes on what the engine said, without the BMW-tool advice", () => {
    expect(engineError("not_run", "The request reached its 60 s limit before IDENT started.", null).message).toBe(
      'Not run: the engine said: "The request reached its 60 s limit before IDENT started." If the time limit was reached, ask again for this ECU on its own. Do not retry in a loop.',
    );
    expect(engineError("not_run", undefined, null).message).toBe(
      "Not run: the engine did not start this job and gave no reason. If the time limit was reached, ask again for this ECU on its own. Do not retry in a loop.",
    );
  });

  it("job_needs_review and bad_request say the engine", () => {
    expect(engineError("job_needs_review", "x", { ecu: "NVE_65", job: "STATUS_X", description: "Steuern", matched: ["steuern"] }).message).toBe(
      'The engine did not run NVE_65 STATUS_X: its description suggests it may do more than read (matched: steuern). Description: "Steuern". ' +
        "The user decides whether this job is safe to run; do not try to get the same reading another way.",
    );
    expect(engineError("job_needs_review", "x", { ecu: "NVE_65", job: "STATUS_X", description: "" }).message).toBe(
      "The engine did not run NVE_65 STATUS_X: the job has no description, so the engine cannot tell that it only reads. " +
        "The user decides whether this job is safe to run; do not try to get the same reading another way.",
    );
    // P5-R41, P5-R44: a job the Zig engine flags (`screenDiffers`) cannot be approved, so no
    // approval is offered; any other value of the key keeps the no-description text.
    const FLAGGED =
      "The engine did not run NVE_65 STATUS_X: its description is written in a form this engine and EdiabasLib read differently, so it cannot be shown to be a read. " +
      "No approval in reviewedJobs can change that, so do not ask the user to approve it: tell the user it was refused, and do not try to get the same reading another way.";
    expect(engineError("job_needs_review", "x", { ecu: "NVE_65", job: "STATUS_X", description: null, matched: [], screenDiffers: true }).message).toBe(FLAGGED);
    for (const other of [false, "true", 1, null]) {
      expect(engineError("job_needs_review", "x", { ecu: "NVE_65", job: "STATUS_X", description: null, matched: [], screenDiffers: other }).message).toContain("the job has no description");
    }
    expect(engineError("bad_request", "unknown param", { parameter: "foo" }).message).toBe(
      'The engine rejected the request as malformed (parameter foo). The engine said: "unknown param". Check the arguments.',
    );
  });

  it("the cable-side EDIABAS errors point at the cable on this Mac", () => {
    const text = (n: number, t: string) => engineError("ediabas_error", "x", { errorCode: n, errorText: t }, true).message;
    expect(text(12, "IFH-0002: NO RESPONSE FROM INTERFACE")).toBe(
      "EDIABAS reported error 12: IFH-0002: NO RESPONSE FROM INTERFACE. The cable itself did not answer, so nothing reached the car: check that it is firmly in the car's OBD port " +
        "(it is powered from there) and plugged into this Mac (bridge_health shows the cable). Ask the user before trying again.",
    );
    const noEcho =
      "The exchange with the cable failed: no valid echo of the request came back from the cable in time, or the send itself failed. " +
      "Check that its switch is set to K-line, the ignition is on, and the cable is firmly in the car's OBD port and plugged into this Mac (bridge_health shows the cable). " +
      "The first read after the cable is plugged in can fail this way with everything in order. " +
      "The request may have reached the car: tell the user, and do not repeat it unless the user asks. Ask the user before trying again.";
    expect(text(13, "IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED")).toBe(`EDIABAS reported error 13: IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED. ${noEcho}`);
    // The engines' echo mismatch (9007, IFH-0003 with no cable reason): what Claude reads of it.
    expect(text(9007, "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED")).toBe(`EDIABAS reported error 9007: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED. ${noEcho}`);
    const notAccepted =
      "The cable did not accept the command: check that it is plugged into this Mac and firmly in the car's OBD port, and run bridge_health to see whether the engine finds it. ";
    expect(text(16, "IFH-0006: COMMAND NOT ACCEPTED")).toBe(
      `EDIABAS reported error 16: IFH-0006: COMMAND NOT ACCEPTED. ${notAccepted}${ECU_OR_CAR}Ask the user before trying again.`,
    );
    expect(text(48, "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED")).toBe(
      `EDIABAS reported error 48: IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED. ${notAccepted}${ECU_OR_CAR}Ask the user before trying again.`,
    );
    // The other codes' advice names no backend.
    expect(text(19, "IFH-0009: NO RESPONSE FROM CONTROLUNIT")).toBe(
      describeAgentError("ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }, true),
    );
    expect(text(19, "IFH-0009: NO RESPONSE FROM CONTROLUNIT")).toContain(IGNITION);
  });
});

// The successors of vmTools.test.ts's "stores no sessions", "no captures folder" and "no data
// folder" tests (deleted with the VM backend): a server always has its data folder now, so an
// empty store says there is no session yet, and a save goes to the captures folder.
describe("the session store is always there", () => {
  it("ediabas_changes with no stored session says none is stored yet, and sends nothing", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend });
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe("No car session is stored on this Mac yet: a session is stored when a read from a car module runs.");
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
  });

  it("ediabas_session_report with save and no session writes nothing and sends nothing", async () => {
    const backend = new StubBackend();
    const dataDir = mkdtempSync(join(tmpdir(), "native-report-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const { call } = await connect({ ediabas: backend, dataDir, capturesDir: join(dataDir, "captures"), snapshots: new SnapshotStore(join(dataDir, "sessions")) });
    const r = await call("ediabas_session_report", { save: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^No car session is stored on this Mac yet/);
    expect(existsSync(join(dataDir, "captures"))).toBe(false);
    expect(backend.jobs).toEqual([]);
  });

  it("ediabas_trend with no stored session answers from the empty store, and sends nothing", async () => {
    const backend = new StubBackend();
    const dataDir = mkdtempSync(join(tmpdir(), "native-trend-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const { call } = await connect({ ediabas: backend, dataDir, capturesDir: join(dataDir, "captures"), snapshots: new SnapshotStore(join(dataDir, "sessions")) });
    const r = await call("ediabas_trend");
    expect(r.isError).toBeFalsy();
    // The empty table: no stored read, no hand row, then the column sources.
    expect(
      r.text.startsWith(
        "Trend: 0 stored reads and 0 hand-kept rows, oldest first. \u2013 = not read.\n\n" +
          "| Date | Source | Car-on | Dash mi | Q SOC (Ah) | SOC % (hand) | SOC fit | Sleep (newest 3) | New cycles | Off-drain mA (calc) | IBS V | Resting V | Wake rows new | Notes |\n" +
          "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n\n" +
          "Sources:\n",
      ),
    ).toBe(true);
    expect(r.text).not.toMatch(/stores no car sessions/);
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
  });
});

describe("ediabas_module_check on native", () => {
  it("reads the vehicle order from the copied fa.trc and sends nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-order-"));
    try {
      const path = join(dir, "fa.trc");
      // A made-up order: no file or value from a real car.
      writeFileSync(path, "E99_#0101&AAAA%0B00*ZZ11$1AA$2BB");
      const backend = new StubBackend();
      const { call } = await connect({
        ediabas: backend,
        nativeHealth: async () => nativeHealth(),
        expectedModules: { always: ["DME"], byOption: { "1AA": ["XYZ"] } },
        vehicleOrderFile: path,
      });
      const r = await call("ediabas_module_check");
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain(`Vehicle order from the copied fa.trc (${path})`);
      expect(r.text).toContain("Expected, not read in this session (2): DME (always), XYZ ($1AA)");
      expect(backend.jobs).toEqual([]);
      expect(backend.batches).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("with an order read from the car and a copied fa.trc whose codes differ, one information line names the difference; nothing is sent (B19)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-order-"));
    try {
      const path = join(dir, "fa.trc");
      // Made-up orders: no file or value from a real car.
      writeFileSync(path, "E99_#0101&AAAA%0B00*ZZ11$1AA$3CC");
      writeFileSync(join(dir, "vehicle-order.json"), JSON.stringify({ version: 1, ecu: "CAS", readAt: "2026-12-10T09:00:00.000Z", order: { chassis: "E99", typeKey: "ZZ11", options: ["1AA", "2BB"], eWords: [], hWords: [], unparsed: [] } }));
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, dataDir: dir, expectedModules: { always: ["DME"], byOption: {} }, vehicleOrderEcu: "CAS", vehicleOrderFile: path });
      const r = await call("ediabas_module_check");
      expect(r.text.split("\n")).toContain("Vehicle order: the car's order and the copied fa.trc differ: +2BB, -3CC");
      expect(backend.jobs).toEqual([]);
      expect(backend.batches).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("with an order read from the car and a copied fa.trc that cannot be read, one information line says it was not compared (B19 fix round 1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-order-"));
    try {
      const path = join(dir, "missing-fa.trc");
      writeFileSync(join(dir, "vehicle-order.json"), JSON.stringify({ version: 1, ecu: "CAS", readAt: "2026-12-10T09:00:00.000Z", order: { chassis: "E99", typeKey: "ZZ11", options: ["1AA", "2BB"], eWords: [], hWords: [], unparsed: [] } }));
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, dataDir: dir, expectedModules: { always: ["DME"], byOption: {} }, vehicleOrderEcu: "CAS", vehicleOrderFile: path });
      const r = await call("ediabas_module_check");
      expect(r.text.split("\n")).toContain(`Vehicle order: the copied fa.trc was not compared with the car's order: ${path} could not be read (ENOENT).`);
      expect(backend.jobs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // PE-R26: the descriptions name the order read from the car.
  it("the descriptions name the order read from the car", async () => {
    const { client } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    const desc = async (c: Client, name: string) => (await c.listTools()).tools.find((t) => t.name === name)!.description ?? "";
    expect(await desc(client, "ediabas_module_check")).toContain("the one last read from the car");
    for (const name of ["ediabas_sweep", "ediabas_census"]) {
      expect(await desc(client, name)).toContain("When vehicleOrder.ecu is set, a fresh run first reads the vehicle order from that module (C_FA_LESEN, in the car session, through the same checks) and decodes it on this Mac");
    }
  });

  it("without vehicleOrder.file, says to set it", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth(), expectedModules: { always: ["DME"], byOption: {} } });
    const r = await call("ediabas_module_check");
    expect(r.text).toContain('No vehicle order (vehicleOrder.ecu is not set; vehicleOrder.file is not set): only "always" modules are expected. Set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });
});

describe("the vehicle order read from the car on native (vehicleOrder.ecu)", () => {
  // Made up: a stream is any text with characters above 0x7F; the decoded text is in the decoder's field order.
  const STREAM = "A\u0081b\u00ff";
  const STREAM2 = "B\u0082c\u00fe";
  const DECODED = "E99_#0101*ZZ11%0B00&AAAA$1AA$2BB";
  const READ_SETS = (stream: string) => [{ FAHRZEUGAUFTRAG: stream, SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }];

  function orderBackend(): StubBackend {
    const b = new StubBackend();
    b.jobAnswer = (body) => {
      if (body.ecu.toUpperCase() === "FA") return jobResult("FA", body.job, [{ JOB_STATUS: "OKAY", STANDARD_FA: DECODED }]) as JobResult;
      if (body.job.toUpperCase() === "C_FA_LESEN") return jobResult(body.ecu, body.job, READ_SETS(STREAM)) as JobResult;
      return jobResult(body.ecu, body.job, [{ STAT_WERT: 1 }]) as JobResult;
    };
    return b;
  }

  async function setup(o: Partial<ServerParts> = {}, health: (n: number) => NativeHealth = () => nativeHealth()) {
    const dataDir = mkdtempSync(join(tmpdir(), "native-order-store-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const backend = orderBackend();
    const logs: string[] = [];
    let healthCalls = 0;
    const snapshots = new SnapshotStore(join(dataDir, "sessions"));
    const c = await connect({
      ediabas: backend,
      nativeHealth: async () => health(++healthCalls),
      dataDir,
      vehicleOrderEcu: "CAS",
      snapshots,
      log: (m) => logs.push(m),
      expectedModules: { always: ["DME"], byOption: { "1AA": ["XYZ"] } },
      ...o,
    });
    const orderFile = join(dataDir, "vehicle-order.json");
    return { ...c, backend, dataDir, logs, snapshots, orderFile, healthCalls: () => healthCalls };
  }

  /** The text from the vehicle-order line on: what this task adds to the answer. */
  const orderPart = (text: string) => text.slice(Math.max(0, text.indexOf("Vehicle order ")));

  it("ediabas_job CAS C_FA_LESEN is decoded and stored, and the answer says so", async () => {
    const t = await setup();
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
    expect(new VehicleOrderStore(t.orderFile, () => {}).load()).toMatchObject({ version: 1, ecu: "CAS", order: { chassis: "E99", options: ["1AA", "2BB"] } });
    expect(readFileSync(t.orderFile, "utf8")).not.toContain(STREAM);
    // PE-R19: nothing this task adds to the answer, and no log line, carries the stream.
    expect(orderPart(r.text)).not.toContain(STREAM);
    expect(orderPart(r.text)).not.toContain("1;");
    expect(t.logs.join("\n")).not.toContain(STREAM);
  });

  // PE-R14: policy, a fresh health check, the pre-flight, then the engine with 10 s; no car session, snapshot or history for FA.
  it("the decoder runs through the guards with a 10 s timeout, and is neither a car read nor a snapshot", async () => {
    let touches = 0;
    const keepAwake = { touch: () => void touches++, stop: () => {} } as unknown as KeepAwake;
    const t = await setup({ keepAwake });
    const r = await t.call("ediabas_job", { ecu: "cas", job: "c_fa_lesen" });
    expect(r.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
    expect(t.backend.jobBodies[1]).toEqual({ ecu: "FA", job: "FA_STREAM2STRUCT", args: `1;${STREAM}`, results: "JOB_STATUS;STANDARD_FA", timeoutSeconds: 10 });
    expect(t.healthCalls()).toBe(2);
    expect(t.backend.fileReads).toContain("FA FA_STREAM2STRUCT");
    expect(touches).toBe(1);
    const sessions = t.snapshots.sessions();
    expect(sessions).toHaveLength(1);
    expect(Object.keys(t.snapshots.load(sessions[0]!.start)!.reads)).toEqual(["CAS:C_FA_LESEN"]);
  });

  // PE-R32: a latch found before the decoder is a final-class failure of its run: the call is an error, not a note.
  it("a latch from the read stops the decoder: nothing more is sent, and the call fails with the latch", async () => {
    const latched = { at: "2026-12-10T09:30:00Z", ecu: "CAS", job: "C_FA_LESEN", what: "gate", reason: "frame_refused" };
    const t = await setup({}, (n) => nativeHealth(n === 1 ? {} : { latch: latched }));
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN"]);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[frame_refused\] The vehicle order decoder \(FA FA_STREAM2STRUCT\), run after the CAS C_FA_LESEN read, failed: The bridge is latched since/);
    expect(r.text).not.toContain("Vehicle order not stored");
    expect(existsSync(t.orderFile)).toBe(false);
    expect(r.text).not.toContain(STREAM);
  });

  // PE-R32 SAFETY: a final-class failure of the decoder (a job that sends nothing) is the loudest signal: an error, never a note.
  it("a frame_refused from the decoder fails the call; nothing is stored and the earlier order is kept", async () => {
    const t = await setup();
    const earlier = { version: 1, ecu: "CAS", readAt: "2026-11-30T08:00:00.000Z", order: { chassis: "E98", options: ["1AA"], eWords: [], hWords: [], unparsed: [] } };
    writeFileSync(t.orderFile, JSON.stringify(earlier));
    const answer = t.backend.jobAnswer!;
    t.backend.jobAnswer = (body) => {
      if (body.ecu.toUpperCase() === "FA") throw new BridgeError("frame_refused", "synthetic gate refusal.");
      return answer(body);
    };
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[frame_refused\] The vehicle order decoder \(FA FA_STREAM2STRUCT\), run after the CAS C_FA_LESEN read, failed: synthetic gate refusal\./);
    expect(r.text).not.toContain("Vehicle order not stored");
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
    expect(JSON.parse(readFileSync(t.orderFile, "utf8"))).toEqual(earlier);
    expect(r.text).not.toContain(STREAM);
    expect(t.logs.join("\n")).not.toContain(STREAM);
    // The same in ediabas_jobs.
    t.backend.answer = (items) => ({ items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, READ_SETS(STREAM)) as JobResult })) });
    const j = await t.call("ediabas_jobs", { jobs: [{ ecu: "CAS", job: "C_FA_LESEN" }] });
    expect(j.isError).toBe(true);
    expect(j.text).toMatch(/^\[frame_refused\] The vehicle order decoder \(FA FA_STREAM2STRUCT\)/);
    expect(JSON.parse(readFileSync(t.orderFile, "utf8"))).toEqual(earlier);
  });

  it("in ediabas_jobs, another item's final-class error keeps the decoder from being sent", async () => {
    const t = await setup();
    t.backend.answer = (items) => ({
      items: items.map((i) =>
        i.ecu === "CAS"
          ? { ok: true, result: jobResult(i.ecu, i.job, READ_SETS(STREAM)) as JobResult }
          : { ok: false, result: null, error: { code: "job_timeout", message: "synthetic", details: null } },
      ),
    });
    const r = await t.call("ediabas_jobs", { jobs: [{ ecu: "CAS", job: "C_FA_LESEN" }, { ecu: "NVE_65", job: "IDENT" }] });
    expect(t.backend.jobs).toEqual([]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("1 of 2 ran.");
    expect(r.text).toContain("Vehicle order not stored: the decoder FA FA_STREAM2STRUCT did not run ([not_run] Not sent: an earlier request of this call ended with [job_timeout], so nothing more was sent.).");
    expect(existsSync(t.orderFile)).toBe(false);
  });

  it("a policy that does not allow the decoder refuses it before anything is sent", async () => {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "policy", "policy.json"), "utf8")) as { allow: { restrictedEcus: Record<string, string[]>; byteArgs?: unknown } };
    delete real.allow.restrictedEcus.FA;
    delete real.allow.byteArgs;
    const bytes = JSON.stringify(real);
    const p7 = PolicyGuard.load(undefined, () => bytes);
    expect(p7.error).toBeNull();
    const t = await setup({ policy: p7 }, () => nativeHealth({ policySha256: p7.sha256 }));
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN"]);
    expect(r.text).toContain("Vehicle order not stored: the decoder FA FA_STREAM2STRUCT did not run ([job_not_allowed] Refused by the job policy: FA FA_STREAM2STRUCT");
    expect(t.healthCalls()).toBe(1);
  });

  // Final review Minor 8: C_FA_LESEN takes no argument; a read with one is not the read the capture describes.
  it("a C_FA_LESEN read with args on vehicleOrder.ecu is not captured", async () => {
    const t = await setup();
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", args: "X" });
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN"]);
    expect(r.text).not.toContain("Vehicle order");
    expect(existsSync(t.orderFile)).toBe(false);
    // Blank args are no argument: captured.
    const blank = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", args: " " });
    expect(blank.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
  });

  it("the same job on another module is not captured", async () => {
    const t = await setup();
    const r = await t.call("ediabas_job", { ecu: "LM_60", job: "C_FA_LESEN" });
    expect(t.backend.jobs).toEqual(["LM_60 C_FA_LESEN"]);
    expect(r.text).not.toContain("Vehicle order");
  });

  it("ediabas_module_check then names the car as the source and sends nothing more", async () => {
    const t = await setup();
    await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    const r = await t.call("ediabas_module_check");
    expect(r.text).toContain("read from the car (CAS C_FA_LESEN)");
    expect(r.text).toContain("XYZ ($1AA)");
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
  });

  it("without any order yet, ediabas_module_check says to read it from the car", async () => {
    const t = await setup();
    const r = await t.call("ediabas_module_check");
    expect(r.text).toContain(
      'No vehicle order (no vehicle order read from the car yet; vehicleOrder.file is not set): only "always" modules are expected. Read it from the car: ediabas_job CAS C_FA_LESEN with the ignition on, or set vehicleOrder.file in config.local.json to a copy of fa.trc.');
  });

  it("without vehicleOrder.ecu nothing is captured", async () => {
    const t = await setup({ vehicleOrderEcu: undefined });
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN"]);
    expect(r.text).not.toContain("Vehicle order");
    expect(existsSync(t.orderFile)).toBe(false);
  });

  it("a read filtered with results is captured only when it keeps FAHRZEUGAUFTRAG and SPEICHER_STATUS", async () => {
    const t = await setup();
    const r1 = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", results: "JOB_STATUS" });
    expect(r1.text).not.toContain("Vehicle order");
    const r2 = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", results: "FAHRZEUGAUFTRAG" });
    expect(r2.text).not.toContain("Vehicle order");
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN", "CAS C_FA_LESEN"]);
    const r3 = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", results: " speicher_status ; fahrzeugauftrag " });
    expect(r3.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
    expect(t.backend.jobs.at(-1)).toBe("FA FA_STREAM2STRUCT");
  });

  // PE-R13: once per call, from the last C_FA_LESEN item on vehicleOrder.ecu that came back ok.
  it("ediabas_jobs decodes the last ok C_FA_LESEN item on vehicleOrder.ecu once", async () => {
    const t = await setup();
    t.backend.answer = (items) => ({
      items: items.map((i, n) => {
        if (i.job !== "C_FA_LESEN") return { ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 1 }]) as JobResult };
        if (n === 3) return { ok: false, error: { code: "ediabas_error", message: "IFH-0009: no response" } };
        return { ok: true, result: jobResult(i.ecu, i.job, READ_SETS(n === 0 ? STREAM2 : STREAM)) as JobResult };
      }),
    });
    const r = await t.call("ediabas_jobs", {
      jobs: [{ ecu: "CAS", job: "C_FA_LESEN" }, { ecu: "DME", job: "IDENT" }, { ecu: "cas", job: "C_FA_LESEN" }, { ecu: "CAS", job: "C_FA_LESEN" }, { ecu: "LM_60", job: "C_FA_LESEN" }],
    });
    expect(r.isError).toBeFalsy();
    expect(t.backend.jobs).toEqual(["FA FA_STREAM2STRUCT"]);
    expect(t.backend.jobBodies[0]).toMatchObject({ args: `1;${STREAM}` });
    expect(r.text.split("Vehicle order stored: E99, type ZZ11, 2 option codes.")).toHaveLength(2);
    expect(t.logs.join("\n")).not.toContain(STREAM);
  });

  it("ediabas_jobs with no ok C_FA_LESEN on vehicleOrder.ecu captures nothing", async () => {
    const t = await setup();
    const r = await t.call("ediabas_jobs", { jobs: [{ ecu: "LM_60", job: "C_FA_LESEN" }, { ecu: "CAS", job: "C_FA_LESEN", results: "JOB_STATUS" }] });
    expect(t.backend.jobs).toEqual([]);
    expect(r.text).not.toContain("Vehicle order");
  });

  // PE-R16 SAFETY: a direct call on FA is not a read from the car: no session, no keep-awake, no snapshot; never watched.
  it("ediabas_job FA FA_STREAM2STRUCT with args leaves no snapshot and no car session", async () => {
    let touches = 0;
    const keepAwake = { touch: () => void touches++, stop: () => {} } as unknown as KeepAwake;
    const t = await setup({ keepAwake });
    const r = await t.call("ediabas_job", { ecu: "FA", job: "FA_STREAM2STRUCT", args: `1;${STREAM}` });
    expect(r.isError).toBeFalsy();
    expect(t.backend.jobs).toEqual(["FA FA_STREAM2STRUCT"]);
    expect(r.text).not.toContain("Car session:");
    expect(touches).toBe(0);
    expect(t.snapshots.sessions()).toEqual([]);
    expect(existsSync(join(t.dataDir, "sessions"))).toBe(false);
    const j = await t.call("ediabas_jobs", { jobs: [{ ecu: "fa", job: "FA_STREAM2STRUCT", args: `1;${STREAM}` }] });
    expect(j.text).not.toContain("Car session:");
    expect(t.snapshots.sessions()).toEqual([]);
    expect(touches).toBe(0);
  });

  // PE-R27: a pre-flight that says the decoder would latch the gate (enforce) sends nothing more.
  it("a would-latch pre-flight verdict for the decoder sends no decoder job, and the line says why", async () => {
    // BEST2 code as in "native preflight" above: move S0, "<83 12 F1 31 2A 01>", then xsend S1, S0. Synthetic.
    const bytes = [0x83, 0x12, 0xf1, 0x31, 0x2a, 0x01];
    const codeBytes = [0x00, 0x18, 0x1c, bytes.length, 0, ...bytes, 0x2a, 0x11, 0x1d, 0x1c, 0x1d, 0x00, 0x01, 0x10, 0x1d, 0x00];
    const t = await setup();
    const fileJob = t.backend.describeFileJob.bind(t.backend);
    t.backend.describeFileJob = async (q: { ecu: string; job: string }) =>
      q.ecu.toUpperCase() === "FA" ? ({ ...(await fileJob(q)), code: Buffer.from(codeBytes).toString("base64") } as DescribeFileJob) : fileJob(q);
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.isError).toBeFalsy();
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN"]);
    expect(r.text).toMatch(/Vehicle order not stored: the decoder FA FA_STREAM2STRUCT did not run \(\[job_would_latch\] /);
    expect(existsSync(t.orderFile)).toBe(false);
    expect(orderPart(r.text)).not.toContain(STREAM);
  });

  // PE-R27: the read's own answer stays whole when the decoder fails.
  it("after a failed decoder run the C_FA_LESEN answer is still in the text, and the call is not an error", async () => {
    const t = await setup();
    const answer = t.backend.jobAnswer!;
    t.backend.jobAnswer = (body) => {
      if (body.ecu.toUpperCase() === "FA") throw new BridgeError("ediabas_error", "synthetic decoder failure");
      return answer(body);
    };
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.isError).toBeFalsy();
    expect(t.backend.jobs).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
    expect(r.text).toContain("SPEICHER_STATUS");
    expect(r.text).toContain("BELEGT");
    expect(r.text).toContain("Vehicle order not stored: the decoder FA FA_STREAM2STRUCT did not run ([ediabas_error] synthetic decoder failure).");
    expect(r.text.indexOf("SPEICHER_STATUS")).toBeLessThan(r.text.indexOf("Vehicle order not stored"));
  });

  // PE-R25: with raw: true the capture line stays, after the JSON; the description says notes can follow it.
  it("with raw: true the capture line follows the JSON, as the description says", async () => {
    const t = await setup();
    const r = await t.call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN", raw: true });
    expect(r.isError).toBeFalsy();
    const [json, ...rest] = r.text.split("\n\nVehicle order stored: ");
    expect(rest).toHaveLength(1);
    // The car-session line is always last (server.ts run()).
    expect(rest[0]).toMatch(/^E99, type ZZ11, 2 option codes\.(\n\nCar session: [^\n]*)?$/);
    expect(JSON.parse(json!)).toMatchObject({ ecu: "CAS", job: "C_FA_LESEN" });
    const tools = (await t.client.listTools()).tools;
    for (const name of ["ediabas_job", "ediabas_jobs"]) expect(tools.find((x) => x.name === name)!.description).toContain("With raw: true, warnings and notes can precede or follow the JSON.");
  });

  it("ediabas_watch refuses FA, as it refuses TMODE", async () => {
    const t = await setup();
    const r = await t.call("ediabas_watch", { ecu: "FA", job: "FA_STREAM2STRUCT", args: `1;${STREAM}`, durationSeconds: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("[invalid_arguments] FA is BMW's vehicle-order decoder, run on this Mac's engine, not a module in the car, so it is not watched. Nothing was sent.");
    expect(t.backend.jobs).toEqual([]);
  });
});

describe("vehicle status", () => {
  const sources = [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }];

  it("native sends voltage sources in a second request", async () => {
    const backend = new StubBackend();
    backend.answer = (items, n) => {
      if (n === 2) throw new BridgeError("frame_refused", "refused");
      return { items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })) };
    };
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth(), voltageSources: sources });
    const r = await call("ediabas_vehicle_status");
    expect(backend.batches).toEqual([
      [
        { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
        { ecu: "UTILITY", job: "STATUS_UBATT" },
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
        { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
      ],
      sources,
    ]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/Ignition \(UTILITY STATUS_ZUENDUNG\): job status OKAY/);
    expect(r.text).toMatch(/Cable supply \(UTILITY STATUS_UBATT; from the cable, not a battery reading\): job status OKAY/);
    expect(r.text).toMatch(/Voltage \(NVE_65 STATUS_BORDNETZSPANNUNG\): error: \[frame_refused\]/);
    expect(r.text).toMatch(/Cable KL15 \(TMODE LESE_SPANNUNG_KL15\): job status OKAY/);
  });

  describe("a second request that fails as a whole shows the engine's own text once against each source", () => {
    const latched =
      'The bridge stopped using the cable at 2026-12-01T10:00:00Z: the frame gate refused a send during NVE_65 STATUS_X. Every job is refused until the owner runs "ediabasd unlatch" in a terminal.';
    const cases: [string, string, unknown][] = [
      ["frame_refused", latched, { what: "send", reason: "service", concept: null, frame: null, latched: true }],
      ["cable_in_use", "screen (pid 4242) has the cable open; close it first.", { errorCode: 9002, errorText: "locked" }],
      ["cable_not_found", "No K+DCAN cable was found.", { errorCode: 9001, errorText: "no_device" }],
    ];
    it.each(cases)("%s", async (code, message, details) => {
      const sourcesTwo = [...sources, { ecu: "N62_TUE", job: "STATUS_UBATT" }];
      const backend = new StubBackend();
      const thrown = engineError(code, message, details, true);
      backend.answer = (items, n) => {
        if (n === 2) throw thrown;
        return { items: items.map((i) => ({ ok: true, result: jobResult(i.ecu, i.job, [{ STAT_WERT: 12.4 }]) as JobResult })) };
      };
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth(), voltageSources: sourcesTwo });
      const r = await call("ediabas_vehicle_status");
      expect(r.isError).toBeFalsy();
      const lines = r.text.split("\n");
      for (const s of sourcesTwo) {
        const line = lines.find((l) => l.includes(`(${s.ecu} ${s.job})`))!;
        expect(line.endsWith(`: error: [${code}] ${thrown.message}`)).toBe(true);
      }
      expect(r.text.split(thrown.message)).toHaveLength(sourcesTwo.length + 1);
      expect(r.text).not.toContain("in use by a BMW tool in the VM");
      expect(r.text).not.toContain("pass it through to the Windows VM");
      expect(r.text).toMatch(/Ignition \(UTILITY STATUS_ZUENDUNG\): job status OKAY/);
      expect(r.text).toMatch(/Cable KL15 \(TMODE LESE_SPANNUNG_KL15\): job status OKAY/);
    });
  });

  it("native with no sources sends one request", async () => {
    const backend = new StubBackend();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth() });
    await call("ediabas_vehicle_status");
    expect(backend.batches).toHaveLength(1);
  });
});

describe("bridge_logs on native", () => {
  // Made-up files in temp folders, as in bridgeLogs.test.ts; nothing here is from a car.
  let dir: string;
  let stateDir: string;
  let traceDir: string;
  let recordDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bridge-logs-tools-"));
    stateDir = join(dir, "state");
    traceDir = join(dir, "trace");
    recordDir = join(dir, "record");
    for (const d of [stateDir, traceDir, recordDir]) mkdirSync(d);
    writeFileSync(join(stateDir, "audit.log"), "made-up audit line\n");
    writeFileSync(join(traceDir, "ifh.trc"), "made-up trace line\n");
    writeFileSync(join(recordDir, "kline-1-1.jsonl"), '{"made":"up"}\n');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A native server whose health reports `folders`; counts the health calls. */
  async function logServer(folders: Partial<NativeHealth>) {
    const ediabas = new StubBackend();
    const asked = { health: 0 };
    const c = await connect({
      ediabas,
      nativeHealth: async () => {
        asked.health++;
        return nativeHealth(folders);
      },
    });
    return { ...c, ediabas, asked };
  }

  it("bridge_logs_read puts the VIN note first for a recording, and not for audit.log", async () => {
    const { call } = await logServer({ stateDir, traceDir: null, recordDir });
    const rec = await call("bridge_logs_read", { path: join(recordDir, "kline-1-1.jsonl") });
    expect(rec.isError).toBeFalsy();
    expect(rec.text.startsWith(`${VIN_NOTE}\n\n`)).toBe(true);
    expect(rec.text).toContain('{"made":"up"}');
    const audit = await call("bridge_logs_read", { path: join(stateDir, "audit.log") });
    expect(audit.isError).toBeFalsy();
    expect(audit.text).toContain("made-up audit line");
    expect(audit.text).not.toContain("VIN");
  });

  it("bridge_logs_read puts the VIN note first for a trace too", async () => {
    const { call } = await logServer({ stateDir, traceDir, recordDir });
    const r = await call("bridge_logs_read", { path: join(traceDir, "ifh.trc"), grep: "TRACE" });
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(`${VIN_NOTE}\n\n`)).toBe(true);
    expect(r.text).toContain('grep "TRACE": 1 matching line');
  });

  it("bridge_logs_read marks the file's text off from its own words, after the VIN note and the header", async () => {
    const { call } = await logServer({ stateDir, traceDir, recordDir });
    const r = await call("bridge_logs_read", { path: join(stateDir, "audit.log") });
    expect(r.isError).toBeFalsy();
    const lines = r.text.split("\n");
    const tag = /^The file's own text follows, not the bridge's words, up to the line \[end of file text ([0-9a-f]{32})\]\./.exec(lines[2]!)?.[1];
    expect(tag).toBeDefined();
    expect(lines.at(-1)).toBe(`[end of file text ${tag}]`);
    expect(lines.slice(3, -1).join("\n")).toContain("made-up audit line");
    const again = await call("bridge_logs_read", { path: join(stateDir, "audit.log") });
    expect(again.text.split("\n").at(-1)).not.toBe(`[end of file text ${tag}]`);
  });

  it("an engine that reports no folders: the tools say so and read nothing", async () => {
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    for (const [tool, args] of [
      ["bridge_logs_list", {}],
      ["bridge_logs_read", { path: join(stateDir, "audit.log") }],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[config_error\]/);
      expect(r.text).toContain("this ediabasd does not report its folders");
      expect(r.text).toContain("rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q)");
      expect(r.text).not.toContain("made-up");
    }
  });

  it("an engine that reports some folder keys and not others counts as older too", async () => {
    const { call } = await logServer({ stateDir, traceDir });
    const r = await call("bridge_logs_list");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[config_error\]/);
    expect(r.text).toContain("this ediabasd does not report its folders");
  });

  it("an engine that reports every folder as null: three not reported, and a read says why nothing is read", async () => {
    const { call } = await logServer({ stateDir: null, traceDir: null, recordDir: null });
    const list = await call("bridge_logs_list");
    expect(list.isError).toBeFalsy();
    expect(list.text).toContain("[0] state: not reported");
    expect(list.text).toContain("[1] trace: not reported");
    expect(list.text).toContain("[2] record: not reported");
    expect(list.text).toContain("No matching files.");
    const read = await call("bridge_logs_read", { path: join(stateDir, "audit.log") });
    expect(read.isError).toBe(true);
    expect(read.text).toMatch(/^\[invalid_arguments\] The engine reports no state, trace or record folder/);
    expect(read.text).not.toContain("made-up");
  });

  it("an engine that cannot be asked: both tools answer its error, as bridge_health does", async () => {
    const down = async () => {
      throw new BridgeError("engine_unavailable", "synthetic: ediabasd could not be started");
    };
    const { call } = await connect({ ediabas: new StubBackend(), nativeHealth: down });
    const health = await call("bridge_health");
    for (const [tool, args] of [
      ["bridge_logs_list", {}],
      ["bridge_logs_read", { path: join(stateDir, "audit.log") }],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[engine_unavailable\]/);
      expect(r.text.split("\n")[0]).toBe(health.text.split("\n")[0]);
      expect(r.text).not.toContain("made-up");
    }
  });

  it("a folder reported as null is listed as not reported, and the others are still served", async () => {
    writeFileSync(join(stateDir, "variants.json"), "{}\n");
    const { call } = await logServer({ stateDir, traceDir: null, recordDir });
    const r = await call("bridge_logs_list");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`[0] state: ${stateDir}`);
    expect(r.text).toContain("[1] trace: not reported");
    expect(r.text).toContain(`[2] record: ${recordDir}`);
    expect(r.text).toContain(join(stateDir, "audit.log"));
    expect(r.text).toContain(join(recordDir, "kline-1-1.jsonl"));
    expect(r.text).not.toContain("ifh.trc");
    const refused = await call("bridge_logs_read", { path: join(traceDir, "ifh.trc") });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^\[invalid_arguments\]/);
    expect(refused.text).not.toContain("made-up trace line");
  });

  it("a reported folder's control characters are not printed, and a folder that is not absolute is not read", async () => {
    const { call } = await logServer({ stateDir: `${stateDir}\u001b[2J`, traceDir: "relative/trace", recordDir });
    const r = await call("bridge_logs_list");
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toContain("\u001b");
    expect(r.text).toContain("[0] state: ");
    expect(r.text).toContain("[1] trace: relative/trace (not read: missing, not a folder, a link, or not a plain absolute path)");
    expect(r.text).not.toContain("audit.log");
  });

  it("a path that is not one of the engine's files is refused and nothing is read", async () => {
    writeFileSync(join(dir, "other.log"), "made-up secret\n");
    const { call } = await logServer({ stateDir, traceDir, recordDir });
    for (const path of [join(dir, "other.log"), join(stateDir, "..", "other.log"), join(traceDir, "ifh.trc.bak")]) {
      const r = await call("bridge_logs_read", { path });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[invalid_arguments\]/);
      expect(r.text).not.toContain("made-up secret");
    }
  });

  it("bridge_logs_list and bridge_logs_read send nothing to the engine but health", async () => {
    const { call, ediabas, asked } = await logServer({ stateDir, traceDir, recordDir });
    expect((await call("bridge_logs_list", { root: 1 })).isError).toBeFalsy();
    expect((await call("bridge_logs_read", { path: join(traceDir, "ifh.trc"), tailBytes: 10 })).isError).toBeFalsy();
    expect(asked.health).toBe(2);
    expect(ediabas.jobs).toEqual([]);
    expect(ediabas.batches).toEqual([]);
    expect(ediabas.describes).toEqual([]);
    expect(ediabas.fileReads).toEqual([]);
    expect(ediabas.ecuLists).toBe(0);
  });

  it("the range rule: tailBytes or offset and length, not both", async () => {
    const { call } = await logServer({ stateDir, traceDir, recordDir });
    const both = await call("bridge_logs_read", { path: join(stateDir, "audit.log"), tailBytes: 10, offset: 0, length: 5 });
    expect(both.isError).toBe(true);
    expect(both.text).toContain("Give either tailBytes, or offset and length, not both.");
    const half = await call("bridge_logs_read", { path: join(stateDir, "audit.log"), offset: 0 });
    expect(half.text).toContain("offset and length go together: give both.");
  });

  it("the two tools' arguments, and their descriptions say a substring and the path as listed", async () => {
    const { client } = await logServer({ stateDir, traceDir, recordDir });
    const tools = (await client.listTools()).tools;
    type Props = Record<string, { description?: string; maximum?: number; minimum?: number }>;
    const props = (list: typeof tools, name: string) => list.find((t) => t.name === name)!.inputSchema.properties as Props;
    const read = props(tools, "bridge_logs_read");
    expect(Object.keys(read)).toEqual(["path", "tailBytes", "offset", "length", "grep"]);
    expect(read.tailBytes).toMatchObject({ minimum: 1, maximum: 65536, description: "Read this many bytes from the end." });
    expect(read.offset).toMatchObject({ minimum: 0, description: "Start of the range in bytes (with length)." });
    expect(read.length).toMatchObject({ minimum: 1, maximum: 65536, description: "Length of the range in bytes (with offset)." });
    expect(read.path!.description).toMatch(/exactly as bridge_logs_list/);
    expect(read.grep!.description).toMatch(/substring/);
    expect(read.grep!.description).not.toMatch(/regular expression/i);
    const list = props(tools, "bridge_logs_list");
    expect(Object.keys(list)).toEqual(["root", "glob", "since", "limit"]);
    expect(list.root!.maximum).toBe(2);
    const readTool = tools.find((t) => t.name === "bridge_logs_read")!;
    expect(readTool.description).toMatch(/exactly as bridge_logs_list/);
    expect(readTool.description).toMatch(/VIN/);
    expect(readTool.description).not.toMatch(/regular expression/i);
    for (const t of tools.filter((x) => x.name.startsWith("bridge_logs"))) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it("the native instructions name the two log tools and that recordings hold the VIN", async () => {
    const { instructions } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    expect(instructions).toContain("bridge_logs_list and bridge_logs_read read the engine's audit log, traces and recordings; traces and recordings hold the VIN.");
  });

  it("the instructions and the sweep's description say census: true reads the idents in the same pass", async () => {
    const { client, instructions } = await connect({ ediabas: new StubBackend(), nativeHealth: async () => nativeHealth() });
    expect(instructions).toContain("ediabas_sweep (census: true reads the idents in the same pass) and ediabas_census: after ediabas_vehicle_status, repeat until done.");
    const sweep = (await client.listTools()).tools.find((t) => t.name === "ediabas_sweep")!;
    const props = sweep.inputSchema.properties as Record<string, { description?: string; type?: string }>;
    expect(props.census).toMatchObject({ type: "boolean", description: "Also ask each module that is not silent or skipped for IDENT in the same pass and store the census, so ediabas_census is not needed." });
    expect(sweep.description).toContain("census: true");
  });
});

/**
 * The pre-flight's read of a job's code (describeFile, to the job engine): this file has no such
 * job, so nothing is judged. A job tool asks twice: before the job, and for the value meanings
 * after it, once the read has stored the module's variant.
 */
const NO_CODE = { answer: { ok: false, error: { code: "job_not_found", message: "synthetic: no code" } } };

describe("createAppServer", () => {
  const FAKE = fileURLToPath(new URL("./fakeEdiabasd.ts", import.meta.url));

  async function app(
    env: Record<string, string>,
    local: Record<string, unknown>,
    script: unknown[],
    extra: { keepAwake?: KeepAwake; enginePin?: (binary: string) => EnginePinCheck } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "native-app-"));
    const logPath = join(dir, "log.jsonl");
    const localPath = join(dir, "config.local.json");
    writeFileSync(localPath, JSON.stringify(local));
    const { config } = loadConfig({ EDIABAS_AUDIT_LOG: join(dir, "audit.log"), ...env }, dir, localPath);
    const spawned: ChildProcess[] = [];
    /** The environment each child was given, as the server built it. */
    const envs: NodeJS.ProcessEnv[] = [];
    const spawnEdiabasd: SpawnFn = (c, args, options) => {
      envs.push(options.env);
      const proc = nodeSpawn(process.execPath, [FAKE, ...args], {
        ...options,
        env: { ...options.env, FAKE_EDIABASD_SCRIPT: JSON.stringify(script), FAKE_EDIABASD_LOG: logPath },
      });
      spawned.push(proc);
      return proc;
    };
    const server = createAppServer(config, {
      log: () => {},
      spawnEdiabasd,
      // Hermetic: no test depends on this checkout's engine-pin.json.
      enginePin: () => ({ ok: true, pinned: null }),
      ...extra,
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
      return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
    };
    // Whole lines only: a test polls this while a fake may be mid-line.
    const read = (path: string) =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .replace(/[^\n]*$/, "")
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => JSON.parse(l) as { kind: string; line?: string; argv: string[]; dotnetRoot: string | null })
        : [];
    const log = () => read(logPath);
    /** The methods a log's engine was asked, in order. */
    const methods = (entries: ReturnType<typeof read>) => entries.filter((e) => e.kind === "req").map((e) => (JSON.parse(e.line!) as { method: string }).method);
    return { client, call, log, methods, spawned, envs, dir, close: () => rmSync(dir, { recursive: true, force: true }) };
  }

  describe("the engine pin", () => {
    const refused = "ediabasd at /x is not the build scripts/update-mac.sh pinned: synthetic. Nothing was sent. Tell the user to run scripts/update-mac.sh and restart Claude.";

    it("a refused pin starts no engine: bridge_health and every car tool are engine_unavailable with the pin's text", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [], { enginePin: () => ({ ok: false, message: refused }) });
      try {
        expect((await a.call("bridge_health")).text).toBe(`[engine_unavailable] ${refused}`);
        expect((await a.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toBe(`[engine_unavailable] ${refused}`);
        expect(a.spawned).toHaveLength(0);
      } finally {
        a.close();
      }
    });

    it("bridge_health says the pin matches, with its commit and date", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [{ answer: { ok: true, result: nativeHealth() } }], {
        enginePin: () => ({ ok: true, pinned: { commit: "0123abcd-dirty", pinnedAt: "2026-12-09T10:00:00Z" } }),
      });
      try {
        const lines = (await a.call("bridge_health")).text.split("\n");
        expect(lines).toContain("Engine pin: matches (commit 0123abcd-dirty, pinned 2026-12-09T10:00:00Z)");
        expect(lines.indexOf("Engine pin: matches (commit 0123abcd-dirty, pinned 2026-12-09T10:00:00Z)")).toBe(lines.findIndex((l) => l.startsWith("Engine: ")) + 1);
      } finally {
        a.close();
      }
    });

    it("bridge_health warns when the binary changed after the running engine started: its next start is refused", async () => {
      let calls = 0;
      const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [{ answer: { ok: true, result: nativeHealth() } }], {
        enginePin: () => (calls++ === 0 ? { ok: true, pinned: { commit: "c", pinnedAt: "t" } } : { ok: false, message: refused }),
      });
      try {
        expect((await a.call("bridge_health")).text).toContain(`WARNING: engine pin: the next start of the engine is refused: ${refused}`);
      } finally {
        a.close();
      }
    });

    it("bridge_health says another engine path is not pinned", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [{ answer: { ok: true, result: nativeHealth() } }]);
      try {
        expect((await a.call("bridge_health")).text).toContain("Engine pin: not pinned (/opt/eb/ediabasd is not the checkout's build)");
      } finally {
        a.close();
      }
    });
  });

  describe("one engine", () => {
    it("one child: ediabas_list_ecus asks the only engine, and no second engine is started", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, {}, [
        { answer: { ok: true, result: nativeHealth() } },
        { answer: { ok: true, result: { ecuPath: "/ecu", count: 0, truncated: false, files: [] } } },
      ]);
      try {
        expect((await a.call("ediabas_list_ecus")).isError).toBeFalsy();
        expect(a.spawned).toHaveLength(1);
        expect(a.methods(a.log())).toEqual(["health", "ecus"]);
      } finally {
        a.close();
      }
    });

    it("an engine that exits 78 on a config error says what was wrong", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, {}, [
        { stderr: "ediabasd: /h/.config/bimmer-bridge/config.json: line 3: a trailing comma is not strict JSON\n", exit: 78 },
      ]);
      try {
        const r = await a.call("bridge_health");
        expect(r.text).toMatch(/^\[engine_unavailable\]/);
        expect(r.text).toContain("ediabasd exited with code 78");
        expect(r.text).toContain("(its last line on stderr: ediabasd: /h/.config/bimmer-bridge/config.json: line 3: a trailing comma is not strict JSON)");
      } finally {
        a.close();
      }
    });
  });

  describe("a setting left over from the VM backend", () => {
    it.each([
      ["EDIABAS_BACKEND=vm", { EDIABAS_BACKEND: "vm" }, {}],
      ['"backend": "vm"', {}, { backend: "vm" }],
      ["EDIABAS_AGENT_URL with no backend named", { EDIABAS_AGENT_URL: "http://192.168.64.3:8765" }, {}],
    ])("with %s no engine starts and every tool says why", async (_n, env: Record<string, string>, local) => {
      const a = await app(env, local, [{ answer: { ok: true, result: nativeHealth() } }]);
      try {
        const tools = (await a.client.listTools()).tools.map((t) => t.name);
        expect(tools).toContain("bridge_health");
        expect(tools.filter((t) => t.startsWith("vm_"))).toEqual([]);
        expect((await a.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toMatch(/^\[config_error\].*removed after 0\.15\.0/s);
        expect((await a.call("bridge_health")).text).toMatch(/^\[config_error\].*asks for the VM backend/s);
        expect((await a.call("ediabas_list_ecus")).text).toMatch(/^\[config_error\]/);
        expect(a.spawned).toEqual([]);
      } finally {
        a.close();
      }
    });
  });

  it("EDIABAS_BACKEND=native starts ediabasd with its config, and bridge_health answers", async () => {
    // The watch server's variables in this server's own environment never reach the engine's.
    vi.stubEnv("EDIABAS_AGENT_URL", "http://192.168.64.3:8765");
    vi.stubEnv("EDIABAS_AGENT_TOKEN", "synthetic-token");
    vi.stubEnv("EDIABAS_VM_NAME", "Win11");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdConfig: "/m2/e.json" }, [
      { answer: { ok: true, result: nativeHealth() } },
    ]);
    try {
      const names = (await a.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("bridge_health");
      expect(names).not.toContain("vm_health");
      const r = await a.call("bridge_health");
      expect(r.text).toContain("cable: free");
      // From the Mac's own policy file, as in vm_health.
      expect(r.text).toMatch(/Job policy: .*\nPolicy revision: \S/);
      expect(a.log()[0]).toMatchObject({ argv: ["serve", "--config", "/m2/e.json"], dotnetRoot: null });
      expect(a.envs).toHaveLength(1);
      for (const k of ["EDIABAS_AGENT_URL", "EDIABAS_AGENT_TOKEN", "EDIABAS_VM_NAME"]) expect(a.envs[0], k).not.toHaveProperty(k);
    } finally {
      a.close();
    }
  });

  it("bridge_health names the unlatch command for the server's own ediabasd and config, always with --config", async () => {
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: "83 57 F1 2E 01 02 2D", frameLength: 7 };
    const withConfig = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd", ediabasdConfig: "/m2/e.json" }, [
      { answer: { ok: true, result: nativeHealth({ latch }) } },
    ]);
    try {
      const r = await withConfig.call("bridge_health");
      expect(r.text).toContain('Every job is refused until the owner runs "/opt/eb/ediabasd --config /m2/e.json unlatch" in a terminal.');
    } finally {
      withConfig.close();
    }
    // No ediabasdConfig: the engines' default config is named all the same, so unlatch reads the config's stateDir.
    const without = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/opt/eb/ediabasd" }, [{ answer: { ok: true, result: nativeHealth({ latch }) } }]);
    try {
      const r = await without.call("bridge_health");
      expect(r.text).toContain(`Every job is refused until the owner runs "/opt/eb/ediabasd --config ${join(without.dir, ".config", "bimmer-bridge", "config.json")} unlatch" in a terminal.`);
      expect(without.log()[0]).toMatchObject({ argv: ["serve", "--config", join(without.dir, ".config", "bimmer-bridge", "config.json")] });
    } finally {
      without.close();
    }
  });

  it("the unlatch command quotes a path the shell would split", async () => {
    const latch = { at: "2026-12-01T10:00:00Z", ecu: "NVE_65", job: "STATUS_X", what: "send", reason: "service", concept: null, frame: null, frameLength: null };
    const a = await app({ EDIABAS_BACKEND: "native" }, { ediabasdPath: "/Users/me/My Tools/ediabasd", ediabasdConfig: "/m2/it's.json" }, [
      { answer: { ok: true, result: nativeHealth({ latch }) } },
    ]);
    try {
      const r = await a.call("bridge_health");
      expect(r.text).toContain(`runs "'/Users/me/My Tools/ediabasd' --config '/m2/it'\\''s.json' unlatch" in a terminal.`);
    } finally {
      a.close();
    }
  });

  it("on native a car read keeps the Mac awake, and a history job's read is stored", async () => {
    let touches = 0;
    const keepAwake = { touch: () => void touches++, stop: () => {} } as unknown as KeepAwake;
    const job = "STATUS_SYSTEMCHECK_PM_INFO_1";
    const a = await app(
      { EDIABAS_BACKEND: "native" },
      {},
      [{ answer: { ok: true, result: nativeHealth() } }, NO_CODE, { answer: { ok: true, result: jobResult("N62_TUE", job, [{ STAT_X: 1 }]), sent: allowedSent(1) } }, NO_CODE],
      { keepAwake },
    );
    try {
      const r = await a.call("ediabas_job", { ecu: "N62_TUE", job });
      expect(r.isError).toBeFalsy();
      expect(touches).toBe(1);
      // The default store, under the test's own home directory.
      const store = JSON.parse(readFileSync(join(a.dir, "Library/Application Support/ediabas-bridge/last-reads.json"), "utf8")) as Record<string, unknown>;
      expect(Object.keys(store)).toEqual([`N62_TUE:${job}`]);
    } finally {
      a.close();
    }
  });

  it("an item's error in ediabas_jobs on native names the cable on this Mac, not the VM", async () => {
    const details = { errorCode: 13, errorText: "IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED" };
    const a = await app({ EDIABAS_BACKEND: "native" }, {}, [
      { answer: { ok: true, result: nativeHealth() } },
      NO_CODE,
      { answer: { ok: true, result: { items: [{ ok: false, result: null, error: { code: "ediabas_error", message: "EDIABAS reported error 13", details } }] }, sent: allowedSent(1) } },
    ]);
    try {
      const r = await a.call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
      expect(a.methods(a.log())).toEqual(["health", "describeFile", "jobs"]);
      expect(r.text).toContain(`NVE_65 IDENT: [ediabas_error] ${engineError("ediabas_error", "EDIABAS reported error 13", details, true).message}`);
      expect(r.text).toContain("plugged into this Mac");
      expect(r.text).not.toMatch(/\bVM\b|UTM/);
    } finally {
      a.close();
    }
  });

  it("a whole-request IFH-0009 from the engine reaches expectedSilent through its details, and resultsUnread keeps the error", async () => {
    // The message names no error number: only the engine's details can say IFH-0009.
    const silent = { expectedSilent: [{ ecu: "PGS_65_2", reason: "fuse F36 pulled" }] };
    const noAnswer = (extra: Record<string, unknown>) => [
      { answer: { ok: true, result: nativeHealth() } },
      NO_CODE,
      { answer: { ok: false, error: { code: "ediabas_error", message: "x", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT", ...extra } }, sent: allowedSent(1) } },
    ];
    const quiet = await app({ EDIABAS_BACKEND: "native" }, silent, noAnswer({}));
    try {
      const r = await quiet.call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
      expect(quiet.methods(quiet.log())).toEqual(["health", "describeFile", "job"]);
      expect(r.isError).toBeFalsy();
      expect(r.text.startsWith("not answering, as expected: fuse F36 pulled (expectedSilent in the settings file)")).toBe(true);
    } finally {
      quiet.close();
    }
    const unread = await app({ EDIABAS_BACKEND: "native" }, silent, noAnswer({ resultsUnread: true }));
    try {
      const r = await unread.call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[ediabas_error\]/);
      expect(r.text).not.toContain("as expected");
    } finally {
      unread.close();
    }
  });

  it("closing the server stops the engine", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, {}, [{ answer: { ok: true, result: nativeHealth() } }]);
    try {
      await a.call("bridge_health"); // starts the child
      expect(a.spawned).toHaveLength(1);
      const exited = new Promise<NodeJS.Signals | null>((resolve) => a.spawned[0]!.once("exit", (_code, signal) => resolve(signal)));
      expect(a.spawned[0]!.killed).toBe(false);
      await a.client.close();
      expect(a.spawned[0]!.killed).toBe(true);
      expect(await exited).toBe("SIGKILL");
    } finally {
      a.close();
    }
  });

  it("an earlier onclose that throws does not stop the engine being stopped", async () => {
    // Every Server built while this is in place starts with an onclose that throws; the first
    // assignment (createAppServer's own hook) replaces it on that instance.
    const throwing = () => {
      throw new Error("earlier onclose failed");
    };
    Object.defineProperty(Server.prototype, "onclose", {
      configurable: true,
      get: () => throwing,
      set(this: object, v: unknown) {
        Object.defineProperty(this, "onclose", { value: v, writable: true, configurable: true, enumerable: true });
      },
    });
    let a!: Awaited<ReturnType<typeof app>>;
    try {
      a = await app({ EDIABAS_BACKEND: "native" }, {}, [{ answer: { ok: true, result: nativeHealth() } }]);
    } finally {
      delete (Server.prototype as { onclose?: unknown }).onclose;
    }
    try {
      await a.call("bridge_health"); // starts the child
      expect(a.spawned).toHaveLength(1);
      expect(a.spawned[0]!.killed).toBe(false);
      await expect(a.client.close()).rejects.toThrow("earlier onclose failed");
      expect(a.spawned[0]!.killed).toBe(true);
    } finally {
      a.close();
    }
  });

  describe("a replay build", () => {
    const replayHealth = () => nativeHealth({}, { state: "replay", port: "/rec/synthetic.jsonl", latency: null });
    const REFUSAL =
      "[config_error] The engine is a replay build (its cable is a recording), and this server would file what it reads in the owner's store. " +
      "Set EDIABAS_DATA_DIR and EDIABAS_HISTORY_FILE to the rehearsal's own, or set ediabasdPath to the installed engine. Nothing was sent. " +
      "A capturesDir in config.local.json must be inside EDIABAS_DATA_DIR too, and EDIABAS_AUDIT_LOG must name the rehearsal's own audit log.";
    /** One call of each ediabas_* tool that asks the engine anything, with arguments that pass the policy and its config checks. */
    const ENGINE_TOOLS: [string, Record<string, unknown>][] = [
      ["ediabas_list_ecus", {}],
      ["ediabas_describe", { ecu: "NVE_65" }],
      ["ediabas_fault_text", { lookups: [{ ecu: "NVE_65", codes: ["944E"] }] }],
      ["ediabas_find_jobs", { ecus: ["NVE_65"], terms: ["STATUS"] }],
      ["ediabas_vehicle_status", {}],
      ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
      ["ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 1 }],
      ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
      ["ediabas_read_faults", { ecus: ["NVE_65"] }],
      ["ediabas_sweep", {}],
      ["ediabas_census", {}],
    ];
    const sweepConfig = { battery: { sweepStopBelowVolts: 11.5 }, expectedModules: { always: ["NVE_65"], byOption: {} } };

    it("refuses every ediabas_* tool on a replay build that would write the owner's store", async () => {
      // Neither EDIABAS_DATA_DIR nor EDIABAS_HISTORY_FILE: the store is the owner's default one.
      const a = await app({ EDIABAS_BACKEND: "native" }, sweepConfig, ENGINE_TOOLS.map(() => ({ answer: { ok: true, result: replayHealth() } })));
      try {
        for (const [tool, args] of ENGINE_TOOLS) {
          const r = await a.call(tool, args);
          expect(r.isError, tool).toBe(true);
          expect(r.text, tool).toBe(REFUSAL);
        }
        // The engine was asked its health once per tool, and nothing else: no job, no jobs, no describe.
        expect(a.methods(a.log())).toEqual(ENGINE_TOOLS.map(() => "health"));
        const { config } = loadConfig({ EDIABAS_BACKEND: "native" }, a.dir);
        expect(config.ownerStore).toBe(true);
        expect(existsSync(config.historyPath!)).toBe(false);
        expect(existsSync(join(config.dataDir!, "sessions"))).toBe(false);
      } finally {
        a.close();
      }
    });

    it("a replay build with its own data and history but the owner's audit log is refused; with its own audit log too it runs", async () => {
      // The two data variables point into a temp folder of the test's own.
      const dir = mkdtempSync(join(tmpdir(), "replay-audit-"));
      const own = { EDIABAS_BACKEND: "native", EDIABAS_DATA_DIR: join(dir, "data"), EDIABAS_HISTORY_FILE: join(dir, "last-reads.json") };
      try {
        // EDIABAS_AUDIT_LOG blank: app() would set it otherwise; blank is unset, so the audit log is the default one (under app()'s temp home).
        const a = await app({ ...own, EDIABAS_AUDIT_LOG: "" }, {}, [{ answer: { ok: true, result: replayHealth() } }]);
        try {
          const r = await a.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
          expect(r.isError).toBe(true);
          expect(r.text).toBe(REFUSAL);
          expect(a.methods(a.log())).toEqual(["health"]);
        } finally {
          a.close();
        }
        expect(loadConfig({ ...own, EDIABAS_AUDIT_LOG: "" }, dir).config.ownerStore).toBe(true);
        // And with EDIABAS_AUDIT_LOG set to the rehearsal's own: the job runs, behind the replay notice.
        const b = await app({ ...own, EDIABAS_AUDIT_LOG: join(dir, "audit.log") }, {}, [
          { answer: { ok: true, result: replayHealth() } },
          NO_CODE,
          { answer: { ok: true, result: jobResult("NVE_65", "IDENT", [{ STAT_X: 1 }]), sent: allowedSent(1) } },
          NO_CODE,
        ]);
        try {
          const r = await b.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
          expect(r.isError).toBeFalsy();
          expect(r.text.split("\n")[0]).toBe(REPLAY_NOTICE);
          expect(b.methods(b.log())).toEqual(["health", "describeFile", "job", "describeFile"]);
          expect(readFileSync(join(dir, "audit.log"), "utf8")).toMatch(/\tediabas_job\tok\t/);
        } finally {
          b.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("on a replay build with its own store, each ediabas_* tool's text starts with the replay notice", async () => {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => replayHealth(), ownerStore: false });
      // Not watch, sweep or census: their runs take time and a data folder, and they ask the same preflight first.
      for (const [tool, args] of ENGINE_TOOLS.filter(([t]) => !["ediabas_watch", "ediabas_sweep", "ediabas_census"].includes(t))) {
        const r = await call(tool, args);
        expect(r.isError, tool).toBeFalsy();
        expect(r.text.split("\n")[0], tool).toBe(REPLAY_NOTICE);
      }
      expect(backend.jobs).toEqual(["NVE_65 IDENT"]);
      // A change to reviewedJobs is still announced, after the replay notice.
      // and the audit log's approvals_changed stays for a change, not for the replay notice.
      let hash = "h0";
      const audited: (boolean | undefined)[] = [];
      const second = await connect({
        ediabas: new StubBackend(),
        nativeHealth: async () => nativeHealth({ approvals: { pinned: 0, ignored: 0, entries: [], hash } }, { state: "replay" }),
        ownerStore: false,
        audit: { record: async (e) => void audited.push(e.approvalsChanged) },
      });
      await second.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      hash = "h1";
      const lines = (await second.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text.split("\n");
      expect(lines[0]).toBe(REPLAY_NOTICE);
      expect(lines[1]).toMatch(/^\[approvals changed\] /);
      expect(audited).toEqual([false, true]);
    });

    it("bridge_health itself is never refused for a replay build", async () => {
      const a = await app({ EDIABAS_BACKEND: "native" }, {}, [{ answer: { ok: true, result: replayHealth() } }]);
      try {
        const r = await a.call("bridge_health");
        expect(r.isError).toBeFalsy();
        expect(r.text.split("\n")).toContain(
          `${REPLAY_WARNING}: its cable is a recording (/rec/synthetic.jsonl), not the car. Nothing it reads comes from the car. It must never be the installed engine.`,
        );
        expect(r.text).not.toContain(REPLAY_NOTICE);
        expect(a.methods(a.log())).toEqual(["health"]);
      } finally {
        a.close();
      }
    });
  });

  it("a relative engine path keeps the native tools, starts no engine, and bridge_health and every ediabas tool say config_error", async () => {
    for (const local of [{ ediabasdPath: "ediabasd" }, { ediabasdConfig: "m2/e.json" }]) {
      const a = await app({ EDIABAS_BACKEND: "native" }, local, [{ answer: { ok: true, result: nativeHealth() } }]);
      try {
        const names = (await a.client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("bridge_health");
        expect(names).not.toContain("vm_health");
        const key = Object.keys(local)[0]!;
        for (const tool of ["bridge_health", "ediabas_list_ecus", "ediabas_job"]) {
          const r = await a.call(tool, tool === "ediabas_job" ? { ecu: "NVE_65", job: "IDENT" } : {});
          expect(r.isError).toBe(true);
          expect(r.text).toMatch(new RegExp(`^\\[config_error\\] config\\.local\\.json ${key} is "`));
        }
        expect(a.spawned).toHaveLength(0);
      } finally {
        a.close();
      }
    }
  });

  it("an unknown backend keeps the tools, and every ediabas tool says config_error before sending anything", async () => {
    const a = await app({ EDIABAS_BACKEND: "wine", EDIABAS_AGENT_URL: "http://127.0.0.1:9", EDIABAS_AGENT_TOKEN: "t" }, {}, []);
    try {
      const names = (await a.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("bridge_health");
      expect(names.filter((n) => n.startsWith("vm_"))).toEqual([]);
      const r = await a.call("ediabas_list_ecus");
      expect(r.text).toMatch(/^\[config_error\] EDIABAS_BACKEND is "wine"; it must be native\./);
      expect(a.spawned).toEqual([]);
    } finally {
      a.close();
    }
  });

  it("vehicleOrder.ecu in config.local.json reaches the server, upper-cased", async () => {
    const a = await app({ EDIABAS_BACKEND: "native" }, { vehicleOrder: { ecu: "cas" }, expectedModules: { always: ["DME"], byOption: {} } }, [{ answer: { ok: true, result: nativeHealth() } }]);
    try {
      const r = await a.call("ediabas_module_check");
      expect(r.text).toContain("no vehicle order read from the car yet");
      expect(r.text).toContain("Read it from the car: ediabas_job CAS C_FA_LESEN with the ignition on");
    } finally {
      a.close();
    }
  });

  it("vehicleOrder.file in config.local.json reaches ediabas_module_check", async () => {
    const orderDir = mkdtempSync(join(tmpdir(), "native-app-order-"));
    const path = join(orderDir, "fa.trc");
    // A made-up order: no file or value from a real car.
    writeFileSync(path, "E99_#0101&AAAA%0B00*ZZ11$1AA$2BB");
    const a = await app({ EDIABAS_BACKEND: "native" }, { vehicleOrder: { file: path }, expectedModules: { always: ["DME"], byOption: {} } }, [{ answer: { ok: true, result: nativeHealth() } }]);
    try {
      const r = await a.call("ediabas_module_check");
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain(`Vehicle order from the copied fa.trc (${path})`);
      expect(a.methods(a.log()).filter((m) => m !== "health")).toEqual([]);
    } finally {
      a.close();
      rmSync(orderDir, { recursive: true, force: true });
    }
  });
});

describe("the Mac's latch (decision 2): a refused frame, a stuck exit or a lost job stops every car tool", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "native-latch-"));
  });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  const IDENT = { ecu: "NVE_65", job: "IDENT" };
  const UNLATCH = "/fake/ediabasd --config /m2/e.json unlatch";
  const refused = () => agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false });

  /** createAppServer on native over the stub engine, its state folder in this test's folder; `health` may be changed between calls. */
  async function stubApp(health: Partial<NativeHealth> = {}) {
    const engine = startStubEngine({}, health, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
    const { config } = loadConfig({ EDIABAS_BACKEND: "native", EDIABAS_AUDIT_LOG: join(dir, "audit.log"), EDIABASD_PATH: "/fake/ediabasd" }, dir);
    const logs: string[] = [];
    const server = createAppServer(
      { ...config, ediabasdConfig: "/m2/e.json" },
      {
        log: (m) => logs.push(m),
        spawnEdiabasd: engine.spawn,
      },
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
      return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
    };
    const jobsSent = () => engine.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs").length;
    return { engine, call, jobsSent, logs, server };
  }

  const latchedText = (at: string, why: string) =>
    `[frame_refused] The bridge is latched since ${at}: ${why}. Every job is refused until the owner runs "${UNLATCH}" in a terminal. ` +
    "Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.";

  function latchFile(engine: StubEngine): Record<string, unknown> {
    return JSON.parse(readFileSync(engine.latchPath, "utf8")) as Record<string, unknown>;
  }

  it("(1, 2) frame_refused writes latch.json (what mac); the next ediabas_job is refused before any job reaches the engine, until latch.json is removed", async () => {
    const a = await stubApp();
    expect(existsSync(a.engine.latchPath)).toBe(false);
    a.engine.setResponders({ "POST /ediabas/job": refused });
    expect((await a.call("ediabas_job", IDENT)).text).toMatch(/^\[frame_refused\]/);
    const latch = latchFile(a.engine);
    expect(latch).toMatchObject({ ecu: "NVE_65", job: "IDENT", what: "mac", reason: "frame_refused", concept: null, frame: "", frameLength: 0 });
    expect(a.jobsSent()).toBe(1);

    a.engine.setResponders({});
    const again = await a.call("ediabas_job", IDENT);
    expect(again.isError).toBe(true);
    expect(again.text).toBe(latchedText(latch.at as string, "the engine's frame gate refused a telegram"));
    expect(a.jobsSent()).toBe(1);

    // The owner's unlatch removes the file: the next call runs.
    rmSync(a.engine.latchPath);
    const ok = await a.call("ediabas_job", IDENT);
    expect(ok.isError).toBeFalsy();
    expect(a.jobsSent()).toBe(2);
  });

  it("(1) a latch the engine left is not replaced, and the refusal names the engine's", async () => {
    const a = await stubApp();
    const engines = { at: "2026-12-09T10:00:00Z", ecu: "NVE_65", job: "IDENT", what: "send", reason: "service", concept: "0006", frame: "83 57 F1 2E", frameLength: 4 };
    a.engine.setResponders({
      "POST /ediabas/job": () => {
        writeFileSync(a.engine.latchPath, JSON.stringify(engines, null, 2));
        return refused();
      },
    });
    await a.call("ediabas_job", IDENT);
    expect(latchFile(a.engine)).toEqual(engines);
    expect((await a.call("ediabas_job", IDENT)).text).toBe(latchedText("2026-12-09T10:00:00Z", "the frame gate refused a send (service) during NVE_65 IDENT"));
    expect(a.jobsSent()).toBe(1);
  });

  it("(3) an engine that reports no latch file is config_error, and nothing is sent", async () => {
    const a = await stubApp({ latchPath: null });
    const r = await a.call("ediabas_job", IDENT);
    expect(r.text).toBe(
      "[config_error] The engine keeps its refusal latch only in memory (it reported no latch file), so a refusal could not outlast it. Nothing was sent. " +
        "Tell the user to check the engine's state folder; bridge_health shows it.",
    );
    expect(a.jobsSent()).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("(4) a latch folder this user cannot write is config_error, and nothing is sent", async () => {
    const a = await stubApp();
    const state = a.engine.stateDir;
    chmodSync(state, 0o500);
    try {
      const r = await a.call("ediabas_job", IDENT);
      expect(r.text).toBe(
        `[config_error] The engine's latch folder ${state} cannot be written (EACCES), so a refusal could not outlast the engine. Nothing was sent. ` +
          "Tell the user: it is stateDir in /m2/e.json, and it must be a folder this user can write.",
      );
      expect(a.jobsSent()).toBe(0);
    } finally {
      chmodSync(state, 0o700);
    }
  });

  it("a latch folder that does not exist yet is made, as the engine would", async () => {
    const missing = join(dir, "not-yet", "state");
    const a = await stubApp({ stateDir: missing, latchPath: join(missing, "latch.json") });
    expect((await a.call("ediabas_job", IDENT)).isError).toBeFalsy();
    expect(existsSync(missing)).toBe(true);
  });

  it("(5) an engine that exits 3 during a job latches stuck_exit: the job is lost, and the next call is refused", async () => {
    const a = await stubApp();
    a.engine.failNext("stuck");
    const lost = await a.call("ediabas_job", IDENT);
    expect(lost.text).toMatch(/^\[ediabas_request_lost\]/);
    expect(lost.text).toContain(`This Mac has latched the bridge: every job is refused until the owner runs "${UNLATCH}" in a terminal.`);
    const latch = latchFile(a.engine);
    expect(latch).toMatchObject({ what: "mac", reason: "stuck_exit", ecu: "NVE_65", job: "IDENT" });
    expect((await a.call("ediabas_read_faults", { ecus: ["NVE_65"] })).text).toBe(latchedText(latch.at as string, "the engine did not stop a job and exited"));
    expect(a.jobsSent()).toBe(1);
  });

  it("(6) the file tools are not refused while latched", async () => {
    const a = await stubApp();
    a.engine.failNext("exit");
    await a.call("ediabas_job", IDENT);
    expect(latchFile(a.engine)).toMatchObject({ what: "mac", reason: "request_lost" });
    const ecus = await a.call("ediabas_list_ecus");
    expect(ecus.isError).toBeFalsy();
    const text = await a.call("ediabas_fault_text", { lookups: [{ ecu: "NVE_65", codes: ["944E"] }] });
    expect(text.text).not.toMatch(/^\[frame_refused\]/);
    expect((await a.call("ediabas_job", IDENT)).text).toMatch(/^\[frame_refused\] The bridge is latched since .*: the engine stopped answering during a job\./);
  });

  it.skipIf(process.getuid?.() === 0)("a latch this Mac cannot write is held in memory: refused with the memory text, shown by bridge_health, until the server restarts", async () => {
    const a = await stubApp();
    const state = a.engine.stateDir;
    a.engine.setResponders({
      "POST /ediabas/job": () => {
        chmodSync(state, 0o500);
        return refused();
      },
    });
    try {
      await a.call("ediabas_job", IDENT);
      expect(existsSync(a.engine.latchPath)).toBe(false);
      chmodSync(state, 0o700);
      a.engine.setResponders({});
      const r = await a.call("ediabas_job", IDENT);
      expect(r.text).toMatch(
        new RegExp(
          "^\\[frame_refused\\] The bridge is latched since \\S+Z: the engine's frame gate refused a telegram\\. " +
            `The Mac could not write the latch to ${a.engine.latchPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(EACCES\\), so it holds it until the MCP server restarts \\(restart Claude\\); ` +
            "the user should check that folder first\\. Nothing was sent\\. Do not retry\\.",
        ),
      );
      expect(r.text).not.toContain("unlatch");
      expect(a.jobsSent()).toBe(1);
      expect((await a.call("bridge_health")).text).toContain(
        "WARNING: this Mac holds a latch in memory (the engine's frame gate refused a telegram); every job is refused until the MCP server restarts.",
      );
    } finally {
      chmodSync(state, 0o700);
    }
  });

  it("a latch this Mac wrote still stops every job when the engine reports another latch file, until that file is removed", async () => {
    const health: Partial<NativeHealth> = {};
    const a = await stubApp(health);
    a.engine.setResponders({ "POST /ediabas/job": refused });
    await a.call("ediabas_job", IDENT);
    const written = a.engine.latchPath;
    expect(latchFile(a.engine)).toMatchObject({ what: "mac", reason: "frame_refused" });
    a.engine.setResponders({});
    // The config's stateDir changed: the engine now reads another folder, where there is no latch.
    const moved = join(dir, "moved");
    Object.assign(health, { stateDir: moved, latchPath: join(moved, "latch.json") });
    const r = await a.call("ediabas_job", IDENT);
    expect(r.text).toMatch(/^\[frame_refused\] The bridge is latched since \S+Z: the engine's frame gate refused a telegram\. /);
    expect(r.text).toContain(`This Mac wrote that latch to ${written}, which is no longer the engine's latch file (its state folder changed), so every job is refused until the owner removes that file in a terminal.`);
    expect(r.text).toContain("This Mac remembers it only until the MCP server restarts: the user should remove the file (or set stateDir back and run unlatch) before restarting Claude.");
    expect(a.jobsSent()).toBe(1);
    rmSync(written);
    expect((await a.call("ediabas_job", IDENT)).isError).toBeFalsy();
    expect(a.jobsSent()).toBe(2);
  });
});

describe("the Mac's latch at shutdown and between preflight and send (B4 review)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "native-latch-race-"));
  });
  afterEach(() => {
    chmodSync(join(dir, "state"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  async function stubServer() {
    mkdirSync(join(dir, "state"), { recursive: true });
    const engine = startStubEngine({}, {}, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
    const { config } = loadConfig({ EDIABAS_BACKEND: "native", EDIABAS_AUDIT_LOG: join(dir, "audit.log"), EDIABASD_PATH: "/fake/ediabasd" }, dir);
    const server = createAppServer(
      { ...config, ediabasdConfig: "/m2/e.json" },
      {
        log: () => {},
        spawnEdiabasd: engine.spawn,
      },
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
      return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
    };
    const jobsSent = () => engine.requests.filter((q) => q.path === "/ediabas/job").length;
    return { engine, server, call, jobsSent };
  }

  it("closing the server (Claude quits) during a job writes latch.json before close returns", async () => {
    const a = await stubServer();
    a.engine.failNext("hang");
    void a.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" }).catch(() => {});
    for (const end = Date.now() + 30_000; a.jobsSent() === 0 && Date.now() < end; ) await sleep(5);
    expect(a.jobsSent()).toBe(1);
    expect(existsSync(a.engine.latchPath)).toBe(false);
    await a.server.close();
    expect(JSON.parse(readFileSync(a.engine.latchPath, "utf8"))).toMatchObject({ what: "mac", reason: "request_lost", ecu: "NVE_65", job: "IDENT" });
  });

  it.skipIf(process.getuid?.() === 0)("a call past its preflight when another call's job latches in memory sends nothing", async () => {
    const a = await stubServer();
    const state = a.engine.stateDir;
    // The first job is refused while its folder cannot be written: the Mac holds the latch in memory.
    a.engine.setResponders({
      "POST /ediabas/job": () => {
        chmodSync(state, 0o500);
        return agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false });
      },
    });
    // Two tools: a second call of the same tool while one runs is refused before its preflight (B20).
    const [first, second] = await Promise.all([a.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" }), a.call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] })]);
    chmodSync(state, 0o700);
    // Both preflights ran before the first job: the second passed its preflight with no latch.
    const order = a.engine.requests.map((q) => q.path.split("?")[0]);
    const firstJob = order.indexOf("/ediabas/job");
    expect(order.slice(0, firstJob).filter((p) => p === "/health")).toHaveLength(2);
    expect(first.text).toMatch(/^\[frame_refused\]/);
    expect(second.text).toMatch(/^\[frame_refused\] The bridge is latched since \S+Z: the engine's frame gate refused a telegram\. The Mac could not write the latch to /);
    expect(a.jobsSent()).toBe(1);
    expect(a.engine.requests.filter((q) => q.path === "/ediabas/jobs")).toHaveLength(0);
  });
});

describe("a fresh engine's health is checked before its first job (B7)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "native-fresh-child-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("an engine replaced in the middle of a watch, now latched, gets no job: the watch stops on its latch", async () => {
    mkdirSync(join(dir, "state"), { recursive: true });
    const engine = startStubEngine({}, {}, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
    const children: ChildProcess[] = [];
    const spawn: SpawnFn = (c, a, o) => {
      const p = engine.spawn(c, a, o);
      children.push(p);
      return p;
    };
    // After the first job's answer: another process latches the engine's state folder, and this engine exits (no latch of the Mac's own).
    let jobs = 0;
    engine.beforeAnswer((r) => {
      if (r.path !== "/ediabas/job" || ++jobs !== 1) return;
      setTimeout(() => {
        writeFileSync(engine.latchPath, JSON.stringify({ at: "2026-12-13T10:00:00Z", ecu: "NVE_65", job: "IDENT", what: "gate", reason: "frame_refused", concept: null, frame: "", frameLength: 0 }));
        children[0]!.kill("SIGKILL");
      }, 0);
    });
    const { config } = loadConfig({ EDIABAS_BACKEND: "native", EDIABAS_AUDIT_LOG: join(dir, "audit.log"), EDIABASD_PATH: "/fake/ediabasd" }, dir);
    const server = createAppServer({ ...config, ediabasdConfig: "/m2/e.json" }, { log: () => {}, spawnEdiabasd: spawn });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    onTestFinished(() => server.close());
    const r = (await client.callTool({ name: "ediabas_watch", arguments: { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 2 } })) as { content: { text?: string }[] };
    const text = r.content.map((c) => c.text ?? "").join("\n");
    expect(children).toHaveLength(2);
    expect(engine.requests.filter((q) => q.path === "/ediabas/job")).toHaveLength(1);
    // The new engine answered one health, before the job it refused; the job was never written to it.
    expect(engine.requests.map((q) => q.path.split("?")[0]).slice(-1)).toEqual(["/health"]);
    expect(text).toMatch(/Stopped at \+00:0\d: \[frame_refused\] The bridge is latched since 2026-12-13T10:00:00Z/);
  });
});

describe("the Mac's second check (C5): a frame its own rule refuses, or a job with no usable record, fails the call and latches", () => {
  /** This test's folder; a test that needs a second engine with a state folder of its own calls fresh(). */
  let dir: string;
  const dirs: string[] = [];
  const fresh = () => {
    dir = mkdtempSync(join(tmpdir(), "native-sent-"));
    dirs.push(dir);
  };
  beforeEach(fresh);
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const IDENT = { ecu: "NVE_65", job: "IDENT" };
  const UNLATCH = "/fake/ediabasd --config /m2/e.json unlatch";
  const CLEAR = { concept: 271, hex: "83 12 F1 14 FF FF", status: "sent" };
  const record = (...frames: unknown[]) => ({ live: true, complete: true, frames });

  async function stubApp(health: Partial<NativeHealth> = {}, log: (m: string) => void = () => {}) {
    const engine = startStubEngine({}, health, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
    const { config } = loadConfig({ EDIABAS_BACKEND: "native", EDIABAS_AUDIT_LOG: join(dir, "audit.log"), EDIABASD_PATH: "/fake/ediabasd" }, dir);
    const server = createAppServer(
      { ...config, ediabasdConfig: "/m2/e.json" },
      {
        log,
        spawnEdiabasd: engine.spawn,
      },
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverT);
    await client.connect(clientT);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text?: string }[] };
      return { ...r, text: r.content.map((c) => c.text ?? "").join("\n") };
    };
    const jobsSent = () => engine.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs").length;
    const latch = () => JSON.parse(readFileSync(engine.latchPath, "utf8")) as Record<string, unknown>;
    return { engine, call, jobsSent, latch };
  }

  /** The job answer the stub gives, with `sent` as given (undefined: no sent at all). */
  const jobWith = (sent: unknown) => () => ({ status: 200, body: jobResult("NVE_65", "IDENT", [{ ID_BMW_NR: "1234567", JOB_STATUS: "OKAY" }]), sent });

  const unavailable = (why: string) =>
    `[telegram_check_unavailable] The engine did not say what it sent for this request (${why}), so this Mac could not check it; its result is not shown. ` +
    `The bridge has stopped: every job is refused until the owner runs "${UNLATCH}" in a terminal. Do not retry. Tell the user; only they can clear it. Do not run it yourself.`;

  it("(1) a job whose record lists 83 12 F1 14 FF FF under 010F is telegram_not_allowed, its result not shown, latched mac_check; the next job is refused before it is sent", async () => {
    const a = await stubApp();
    a.engine.setResponders({ "POST /ediabas/job": jobWith(record(ALLOWED_FRAME, CLEAR)) });
    const r = await a.call("ediabas_job", IDENT);
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "[telegram_not_allowed] This Mac's own telegram check refused a frame the engine says it sent: 83 12 F1 14 FF FF under concept 010F (service). " +
        "The job may have changed something on the car; its result is not shown. " +
        `The bridge has stopped: every job is refused until the owner runs "${UNLATCH}" in a terminal. ` +
        "Never retry, and do not look for another job, ECU or tool; tell the user exactly what was refused. Do not run it yourself.",
    );
    expect(r.text).not.toContain("1234567");
    const latch = a.latch();
    expect(latch).toEqual({ at: latch.at, ecu: "NVE_65", job: "IDENT", what: "mac_check", reason: "service", concept: "010F", frame: "83 12 F1 14 FF FF", frameLength: 6 });
    expect(a.jobsSent()).toBe(1);

    a.engine.setResponders({});
    const again = await a.call("ediabas_job", IDENT);
    expect(again.text).toBe(
      `[frame_refused] The bridge is latched since ${String(latch.at)}: this Mac's own telegram check refused a frame the engine sent (83 12 F1 14 FF FF, concept 010F, service). ` +
        `Every job is refused until the owner runs "${UNLATCH}" in a terminal. Nothing was sent. Do not retry. Tell the user; only they can clear it. bridge_health shows the latch. Do not run it yourself.`,
    );
    expect(a.jobsSent()).toBe(1);
  });

  it("(2) an ok live job whose whole record lists no frame returns its result and latches nothing: a job that only reads the cable writes none", async () => {
    const a = await stubApp();
    a.engine.setResponders({ "POST /ediabas/job": jobWith(record()) });
    const r = await a.call("ediabas_job", IDENT);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("1234567");
    expect(existsSync(a.engine.latchPath)).toBe(false);
    a.engine.setResponders({});
    expect((await a.call("ediabas_job", IDENT)).isError).toBeFalsy();
    expect(a.jobsSent()).toBe(2);
  });

  it("(2) ediabas_vehicle_status: the fixed request (UTILITY, TMODE) lists no frame, its four readings are shown, nothing latches, and the next call goes", async () => {
    const a = await stubApp();
    const fixed = ["STATUS_ZUENDUNG", "STATUS_UBATT", "LESE_SPANNUNG_KL30", "LESE_SPANNUNG_KL15"];
    a.engine.setResponders({
      "POST /ediabas/jobs": (q) => {
        const items = (q.body as { items: { ecu: string; job: string }[] }).items;
        expect(items.map((it) => it.job)).toEqual(fixed);
        return {
          status: 200,
          body: { items: items.map((it) => ({ ok: true, result: jobResult(it.ecu, it.job, [{ STAT_WERT: 12.5 }]), error: null })), durationMs: 5 },
          sent: record(),
        };
      },
    });
    const r = await a.call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toContain("telegram_check_unavailable");
    expect(r.text).toMatch(/Ignition \(UTILITY STATUS_ZUENDUNG\): job status OKAY/);
    expect(r.text).toMatch(/Cable supply \(UTILITY STATUS_UBATT; from the cable, not a battery reading\): job status OKAY/);
    expect(r.text).toMatch(/Cable KL30 \(TMODE LESE_SPANNUNG_KL30; from the cable, not a battery reading\): job status OKAY/);
    expect(r.text).toMatch(/Cable KL15 \(TMODE LESE_SPANNUNG_KL15\): job status OKAY/);
    expect(existsSync(a.engine.latchPath)).toBe(false);
    const again = await a.call("ediabas_vehicle_status");
    expect(again.isError).toBeFalsy();
    expect(again.text).not.toMatch(/frame_refused|latched/);
    expect(a.jobsSent()).toBe(2);
  });

  it.skipIf(process.getuid?.() === 0)("a finding whose latch cannot be written says the Mac holds it in memory, in place of the unlatch command", async () => {
    const a = await stubApp();
    const state = a.engine.stateDir;
    a.engine.setResponders({
      "POST /ediabas/job": () => {
        chmodSync(state, 0o500);
        return jobWith(record(CLEAR))();
      },
    });
    try {
      const r = await a.call("ediabas_job", IDENT);
      expect(r.text).toContain(
        "its result is not shown. The bridge has stopped. The Mac could not write the latch to " +
          `${a.engine.latchPath} (EACCES), so it holds it until the MCP server restarts (restart Claude); the user should check that folder first. Never retry,`,
      );
      expect(r.text).not.toContain("unlatch");
      expect(existsSync(a.engine.latchPath)).toBe(false);
    } finally {
      chmodSync(state, 0o700);
    }
    a.engine.setResponders({});
    expect((await a.call("ediabas_job", IDENT)).text).toMatch(/^\[frame_refused\] The bridge is latched since \S+Z: this Mac's own telegram check refused a frame the engine sent \(83 12 F1 14 FF FF, concept 010F, service\)\. The Mac could not write/);
    expect(a.jobsSent()).toBe(1);
  });

  it("(3) a job answer with no sent is telegram_check_unavailable, and latched", async () => {
    const a = await stubApp();
    a.engine.setResponders({ "POST /ediabas/job": jobWith(undefined) });
    expect((await a.call("ediabas_job", IDENT)).text).toBe(unavailable("no record in its answer"));
    expect(a.latch()).toMatchObject({ what: "mac", reason: "no_record" });
  });

  it("an incomplete record, or one that cannot be read, is telegram_check_unavailable", async () => {
    const a = await stubApp();
    a.engine.setResponders({ "POST /ediabas/job": jobWith({ live: true, complete: false, frames: [] }) });
    expect((await a.call("ediabas_job", IDENT)).text).toBe(unavailable("the record is incomplete"));
    fresh();
    const b = await stubApp();
    b.engine.setResponders({ "POST /ediabas/job": jobWith(record({ ...ALLOWED_FRAME, hex: "82 12 G1" })) });
    expect((await b.call("ediabas_job", IDENT)).text).toBe(unavailable("the record cannot be read: frame 0 is not spaced hex bytes"));
  });

  describe.skipIf(process.getuid?.() === 0)("an unreadable record whose latch cannot be written (B12)", () => {
    const UNREADABLE = "the record cannot be read: frame 0 is not spaced hex bytes";
    /** The stub's job answers with an unreadable record, after making the latch folder read-only. */
    const unwritable = (a: { engine: StubEngine }) =>
      a.engine.setResponders({
        "POST /ediabas/job": () => {
          chmodSync(a.engine.stateDir, 0o500);
          return jobWith(record({ ...ALLOWED_FRAME, hex: "82 12 G1" }))();
        },
      });
    const memoryLatch = (a: { engine: StubEngine }) => `The bridge has stopped. The Mac could not write the latch to ${a.engine.latchPath} (EACCES)`;
    const TAIL = "Do not retry. Tell the user; only they can clear it. Do not run it yourself.";

    it("the text says the bridge stopped and the Mac holds the latch in memory, and the next job is refused unsent", async () => {
      const a = await stubApp();
      unwritable(a);
      try {
        const r = await a.call("ediabas_job", IDENT);
        expect(r.text.startsWith(`[telegram_check_unavailable] The engine did not say what it sent for this request (${UNREADABLE}), so this Mac could not check it; its result is not shown. ${memoryLatch(a)}`)).toBe(true);
        expect(r.text.endsWith(TAIL)).toBe(true);
        expect(r.text).not.toContain("unlatch");
        expect(r.text).not.toContain("1234567");
      } finally {
        chmodSync(a.engine.stateDir, 0o700);
      }
      a.engine.setResponders({});
      expect((await a.call("ediabas_job", IDENT)).text).toMatch(/^\[frame_refused\] The bridge is latched since \S+Z: /);
      expect(a.jobsSent()).toBe(1);
    });

    it("a check that throws on the way (here its log of the memory latch) gets checkStopped's sentence through the server's wiring", async () => {
      const a = await stubApp({}, (m) => {
        if (m.startsWith("latched the bridge in memory only")) throw new Error("synthetic log fault");
      });
      unwritable(a);
      try {
        const r = await a.call("ediabas_job", IDENT);
        expect(
          r.text.startsWith(
            "[telegram_check_unavailable] The engine did not say what it sent for this request (the record cannot be read: the check failed: synthetic log fault), " +
              `so this Mac could not check it; its result is not shown. ${memoryLatch(a)}`,
          ),
        ).toBe(true);
        expect(r.text.endsWith(TAIL)).toBe(true);
      } finally {
        chmodSync(a.engine.stateDir, 0o700);
      }
      expect(a.jobsSent()).toBe(1);
    });
  });

  it("(4) a jobs batch whose third item's frame is refused fails as a whole: no item's result is shown", async () => {
    const a = await stubApp();
    a.engine.setResponders({
      "POST /ediabas/jobs": (q) => {
        const items = (q.body as { items: { ecu: string; job: string }[] }).items;
        return {
          status: 200,
          body: { items: items.map((it) => ({ ok: true, result: jobResult(it.ecu, it.job, [{ STAT_WERT: 77.7 }]), error: null })), durationMs: 5 },
          sent: record(ALLOWED_FRAME, ALLOWED_FRAME, CLEAR),
        };
      },
    });
    const items = [IDENT, { ecu: "NVE_65", job: "STATUS_A" }, { ecu: "NVE_65", job: "STATUS_B" }];
    const r = await a.call("ediabas_jobs", { jobs: items });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[telegram_not_allowed\] This Mac's own telegram check refused a frame the engine says it sent: 83 12 F1 14 FF FF under concept 010F \(service\)\./);
    expect(r.text).not.toContain("77.7");
    expect(a.latch()).toMatchObject({ ecu: null, job: null, what: "mac_check", reason: "service", concept: "010F" });
  });

  it("a jobs answer that has only per-item records, none at its top level, is no_record: the items' records are never read", async () => {
    const a = await stubApp();
    a.engine.setResponders({
      "POST /ediabas/jobs": (q) => {
        const items = (q.body as { items: { ecu: string; job: string }[] }).items;
        return {
          status: 200,
          body: { items: items.map((it) => ({ ok: true, result: jobResult(it.ecu, it.job, [{ STAT_WERT: 77.7 }]), error: null, sent: allowedSent(1) })), durationMs: 5 },
          sent: undefined,
        };
      },
    });
    const r = await a.call("ediabas_jobs", { jobs: [IDENT, { ecu: "NVE_65", job: "STATUS_A" }] });
    expect(r.text).toBe(unavailable("no record in its answer"));
    expect(r.text).not.toContain("77.7");
    expect(a.latch()).toMatchObject({ what: "mac", reason: "no_record", ecu: null, job: null });
  });

  it("a live jobs answer whose whole record lists no frame is no finding, whether every item failed or one answered", async () => {
    const batch = (failAll: boolean) => (q: { body: unknown }) => {
      const items = (q.body as { items: { ecu: string; job: string }[] }).items;
      return {
        status: 200,
        body: {
          items: items.map((it, i) =>
            failAll || i === 0
              ? { ok: false, result: null, error: { code: "ediabas_error", message: "failed", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } } }
              : { ok: true, result: jobResult(it.ecu, it.job, [{ STAT_WERT: 1 }]), error: null },
          ),
          durationMs: 5,
        },
        sent: record(),
      };
    };
    const items = [IDENT, { ecu: "NVE_65", job: "STATUS_A" }];
    const failed = await stubApp();
    failed.engine.setResponders({ "POST /ediabas/jobs": batch(true) });
    const f = await failed.call("ediabas_jobs", { jobs: items });
    expect(f.text).not.toMatch(/^\[telegram_check_unavailable\]/);
    expect(f.text).toContain("IFH-0009");
    expect(existsSync(failed.engine.latchPath)).toBe(false);

    fresh();
    const one = await stubApp();
    one.engine.setResponders({ "POST /ediabas/jobs": batch(false) });
    const o = await one.call("ediabas_jobs", { jobs: items });
    expect(o.isError).toBeFalsy();
    expect(o.text).toContain("1 of 2 ran.");
    expect(existsSync(one.engine.latchPath)).toBe(false);
  });

  it("an engine error with a refused frame in its record is telegram_not_allowed, and the latch is the Mac's check's (P13)", async () => {
    const a = await stubApp();
    a.engine.setResponders({ "POST /ediabas/job": () => ({ ...agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false }), sent: record(CLEAR) }) });
    expect((await a.call("ediabas_job", IDENT)).text).toMatch(/^\[telegram_not_allowed\] /);
    expect(a.latch()).toMatchObject({ what: "mac_check", reason: "service" });
  });

  it("(5) an engine whose health lacks sentLog: 1 is config_error, and nothing is sent", async () => {
    const a = await stubApp({ sentLog: undefined });
    const r = await a.call("ediabas_job", IDENT);
    expect(r.text).toBe(
      "[config_error] This engine (ediabasd-zig 0.1.0) does not report what it sends, so this Mac cannot check it. Nothing was sent. " +
        "Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude.",
    );
    expect(a.jobsSent()).toBe(0);
    expect((await a.call("ediabas_list_ecus")).isError).toBeFalsy();
  });

  it("(5) a replay build without sentLog is refused too (P23), and so is a sentLog other than 1", async () => {
    for (const h of [nativeHealth({ sentLog: undefined }, { state: "replay" }), nativeHealth({ sentLog: 2 })]) {
      const backend = new StubBackend();
      const { call } = await connect({ ediabas: backend, nativeHealth: async () => h });
      expect((await call("ediabas_job", IDENT)).text).toMatch(/^\[config_error\] This engine \(ediabasd-zig \d+\.\d+\.\d+\) does not report what it sends/);
      expect(backend.jobs).toEqual([]);
    }
  });

  it("(6) the sweep and every car loop stop for good on both codes", () => {
    expect(FINAL_CODES.has("telegram_not_allowed")).toBe(true);
    expect(FINAL_CODES.has("telegram_check_unavailable")).toBe(true);
  });

  it("T13: a telegram rule that did not load refuses every car tool before sending (telegram_check_unavailable), with no latch", async () => {
    const backend = new StubBackend();
    const rule = TelegramRule.load(join(dir, "missing-telegrams.json"));
    expect(rule.loadError).not.toBeNull();
    const { call } = await connect({ ediabas: backend, nativeHealth: async () => nativeHealth(), telegramRule: rule });
    const r = await call("ediabas_job", IDENT);
    expect(r.text).toMatch(
      /^\[telegram_check_unavailable\] This Mac's own telegram rule \(policy\/telegrams\.json\) did not load \(.+\), so it could not check what the engine sends\. Nothing was sent\. /,
    );
    expect((await call("ediabas_read_faults", { ecus: ["NVE_65"] })).text).toMatch(/^\[telegram_check_unavailable\] /);
    expect(backend.jobs).toEqual([]);
    expect(backend.batches).toEqual([]);
    expect(existsSync(join(STATE_DIR, "latch.json"))).toBe(false);
  });
});

describe("a tool's own time limit is judged again as its request is written (it may have waited behind another tool's)", () => {
  async function timed() {
    const clock = { t: Date.parse("2026-12-20T10:00:00Z") };
    const backend = new StubBackend();
    const now = () => clock.t;
    const dataDir = mkdtempSync(join(tmpdir(), "native-at-write-"));
    DATA_DIRS.push(dataDir);
    const c = await connect({ ediabas: backend, now, dataDir, snapshots: new SnapshotStore(join(dataDir, "sessions"), now) });
    return { ...c, clock, backend };
  }

  it("ediabas_watch: a first run that waited past the duration is not sent, and the answer says so", async () => {
    const t = await timed();
    t.backend.waits = () => void (t.clock.t += 40_000);
    const r = await t.call("ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 5 });
    expect(t.backend.jobs).toEqual([]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Stopped at +00:40: the watch's time was up while its first run waited behind another request; nothing was sent.\nRan 0 times in 40 s.");
  });

  it("ediabas_watch: a later run that waited past the duration is not sent, and the watch ends as its time was up", async () => {
    const t = await timed();
    t.backend.waits = () => void (t.clock.t += t.backend.jobs.length === 0 ? 900 : 40_000);
    const r = await t.call("ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 5 });
    expect(t.backend.jobs).toEqual(["NVE_65 IDENT"]);
    expect(r.text).not.toContain("Stopped");
    expect(r.text).toMatch(/Ran 1 time in \d+ s\./);
  });

  it("ediabas_drain_read: a step that waited past the budget is not sent and is a step left", async () => {
    const t = await timed();
    await t.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    t.backend.waits = (first) => void (t.clock.t += first.job === "FS_LESEN" ? 20_000 : 0);
    const r = await t.call("ediabas_drain_read", { budgetSeconds: 25 });
    expect(t.backend.batches).toHaveLength(1);
    expect(t.backend.batches[0]!.map((i) => i.ecu)).toEqual(["KGM_60", "KGM_60", "N62_TUE", "N62_TUE", "N62_TUE"]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Step 1 done: ");
    expect(r.text).not.toContain("Step 2 done");
    expect(r.text).toContain("Steps left: 2, 3. Call ediabas_drain_read again.");
  });

  it("ediabas_drain_read: the call's first step runs however long it waited", async () => {
    const t = await timed();
    await t.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    t.backend.waits = () => void (t.clock.t += 30_000);
    const r = await t.call("ediabas_drain_read", { budgetSeconds: 25 });
    expect(t.backend.batches).toHaveLength(1);
    expect(r.text).toContain("Steps left: 2, 3.");
  });
});
