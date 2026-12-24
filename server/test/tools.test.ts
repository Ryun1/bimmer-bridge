import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeClient } from "../src/nativeClient.js";
import { NOTICE_ENTRIES_MAX } from "../src/approvalWatch.js";
import { KeepAwake } from "../src/keepAwake.js";
import { createAppServer } from "../src/server.js";
import { loadConfig, type ExpectedModules, type ObdReaderSettings } from "../src/config.js";
import { localTime } from "../src/formatCommon.js";
import * as formatEdiabas from "../src/formatEdiabas.js";
import { PolicyGuard } from "../src/policy.js";
import { SessionLog } from "../src/sessionLog.js";
import { agentErr, defaultResponders, jobResult, jobsResponder, phase2Health, sendingCode, startStubEngine, type Reply, type Responder, type StubEngine } from "./stubEngine.js";

let dir: string;
let agent: StubEngine;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ediabas-tools-"));
  // A real Ecu folder holding (made-up) files for the SGBDs the engine describes: the Mac keeps a
  // pre-flight verdict only with its file's hash, as it does with the engine's own folder.
  agent = startStubEngine({}, {}, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

interface Setup {
  obdReader?: ObdReaderSettings;
  env?: Record<string, string>;
  policy?: PolicyGuard;
  now?: () => number;
  voltageSources?: { ecu: string; job: string }[];
  keepAwake?: KeepAwake;
  expectedSilent?: { ecu: string; reason: string }[];
  battery?: { warnBelowVolts?: number; ignitionOnAmps?: number; sweepStopBelowVolts?: number };
  expectedModules?: ExpectedModules;
  preflight?: "enforce" | "warn";
  preflightExceptions?: { job: string; reason: string }[];
  trendCodes?: { ecu: string; code: string; info?: boolean; label: string }[];
  moduleLabels?: Record<string, string>;
  optionChecks?: { code: string; label: string }[];
  /** config.local.json vehicleOrder.file: on native, the copied fa.trc (after the order read from the car). */
  vehicleOrderFile?: string;
  /** config.local.json vehicleOrder.ecu: the module the vehicle order is read from (C_FA_LESEN). */
  vehicleOrderEcu?: string;
  /** How messages name the settings file (Config.settingsName); default as loadConfig gives it. */
  settingsName?: string;
}

const NVE_VOLTAGE = [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }];

async function connect(s: Setup = {}) {
  const auditPath = join(dir, "logs", "audit.log");
  // The native backend on the stub engine.
  const env = { EDIABAS_AUDIT_LOG: auditPath, ...s.env };
  const { config: loaded } = loadConfig(env, dir);
  const config = { ...loaded, voltageSources: s.voltageSources ?? [], expectedSilent: s.expectedSilent ?? [], battery: s.battery ?? {}, expectedModules: s.expectedModules ?? loaded.expectedModules, preflight: s.preflight ?? loaded.preflight, preflightExceptions: s.preflightExceptions ?? loaded.preflightExceptions, trendCodes: s.trendCodes ?? loaded.trendCodes, moduleLabels: s.moduleLabels ?? loaded.moduleLabels, optionChecks: s.optionChecks ?? loaded.optionChecks, vehicleOrder: s.vehicleOrderFile || s.vehicleOrderEcu ? { ...(s.vehicleOrderFile ? { file: s.vehicleOrderFile } : {}), ...(s.vehicleOrderEcu ? { ecu: s.vehicleOrderEcu } : {}) } : loaded.vehicleOrder, settingsName: s.settingsName ?? loaded.settingsName, obdReader: s.obdReader ?? loaded.obdReader };
  const logs: string[] = [];
  const server = createAppServer(config, {
    log: (m) => logs.push(m),
    policy: s.policy,
    now: s.now,
    keepAwake: s.keepAwake,
    spawnEdiabasd: agent.spawn,
    // The stub engine is spawned under the default engine path; a built but unpinned engine in
    // this checkout must not refuse it (follow-up B1).
    enginePin: () => ({ ok: true, pinned: null }),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
    };
    return { ...r, text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") };
  };
  const auditLines = async () => (await readFile(auditPath, "utf8")).trimEnd().split("\n");
  return { client, call, logs, auditLines };
}

/** An engine without jobs' startWithinSeconds rejects the module loop's request as an unknown key of a jobs body (ediabasd/src/service/request.zig). */
const oldEngine = () => agentErr(400, "bad_request", "Unknown property 'startWithinSeconds'.", { parameter: "startWithinSeconds" });
/** The server's text for it (errors.ts describeAgentError, bad_request). */
const OLD_ENGINE_TEXT = `The engine rejected the request as malformed (parameter startWithinSeconds). The engine said: "Unknown property 'startWithinSeconds'.". Check the arguments.`;

function override(key: string, r: Responder): void {
  agent.setResponders({ [key]: r });
}

/** The pre-flight's read of a job's code: describe-file of one job (ediabas_describe's job view asks the same). */
const isJobFileRead = (r: { path: string }) => r.path.startsWith("/ediabas/describe-file?") && new URL(r.path, "http://stub").searchParams.has("job");

/** Requests other than discovery's /hello probe and /health, with or without describe-file reads of one job (the pre-flight's). */
function toolRequests(o: { jobFileReads?: boolean } = {}): StubEngine["requests"] {
  return agent.requests.filter((r) => r.path !== "/health" && !r.path.startsWith("/hello?") && (o.jobFileReads === true || !isJobFileRead(r)));
}

const brokenPolicy = () => PolicyGuard.load("/nonexistent/policy.json");

/**
 * A copy of test/data/fa.trc on this Mac, written 2026-11-29T14:02:00Z, for vehicleOrderFile: on
 * native the copied file is where the vehicle order comes from (vehicleOrder.ts:104), where the VM
 * read NCS Expert's fa.trc through GET /logs/read.
 */
async function copiedFa(): Promise<string> {
  const path = join(dir, "fa.trc");
  await writeFile(path, readFileSync(new URL("./data/fa.trc", import.meta.url)));
  const at = new Date("2026-11-29T14:02:00Z");
  await utimes(path, at, at);
  return path;
}

/**
 * The jobs the tools sent, in order: each job request, and each item of a module-loop group (a jobs
 * request with startWithinSeconds, which the stub answers job by job) with the request's timeout.
 */
function jobBodies(): { ecu: string; job: string; args?: string; timeoutSeconds?: number }[] {
  type Body = { ecu: string; job: string; args?: string; timeoutSeconds?: number };
  return toolRequests().flatMap((r) => {
    if (r.path === "/ediabas/job") return [JSON.parse(r.body) as Body];
    if (r.path !== "/ediabas/jobs") return [];
    const b = JSON.parse(r.body) as { items: Body[]; timeoutSeconds?: number; startWithinSeconds?: number };
    if (b.startWithinSeconds === undefined) return [];
    return b.items.map((it) => (b.timeoutSeconds === undefined ? it : { ...it, timeoutSeconds: b.timeoutSeconds }));
  });
}

/** Holds the first job request `match` accepts (or jobs request with an item it accepts) until `release()`; `reached` settles when it arrives. */
function holdJob(match: (b: { ecu: string; job: string }) => boolean): { reached: Promise<void>; release: () => void } {
  let entered!: () => void;
  const reached = new Promise<void>((res) => (entered = res));
  let release!: () => void;
  const held = new Promise<void>((res) => (release = res));
  let done = false;
  agent.beforeAnswer((r) => {
    type B = { ecu: string; job: string };
    const hit = r.path === "/ediabas/job" ? match(r.body as B) : r.path === "/ediabas/jobs" && ((r.body as { items?: B[] }).items ?? []).some(match);
    if (done || !hit) return;
    done = true;
    entered();
    return held;
  });
  return { reached, release };
}

describe("the stub engine", () => {
  it("answers a job through createAppServer on the native path", async () => {
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("NVE_65");
  });

  it("gives an engine error the engine's wording", async () => {
    override("POST /ediabas/job", () => agentErr(409, "cable_in_use", "x"));
    const { call } = await connect();
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).toMatch(/^\[cable_in_use\]/);
    expect(agent.requests.filter((q) => q.path === "/ediabas/job")).toHaveLength(1);
  });

  it("a job request the engine may have run is ediabas_request_lost, and the audit line says so", async () => {
    agent.failNext("exit");
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[ediabas_request_lost\] The native engine \(ediabasd\) exited or stopped answering/);
    expect((await auditLines()).at(-1)).toContain("\tediabas_request_lost\t");
  });

  it("does not re-send a job when the engine exits after receiving it", async () => {
    const { call } = await connect();
    for (const [tool, path] of [
      ["ediabas_job", "/ediabas/job"],
      ["ediabas_read_faults", "/ediabas/jobs"],
    ] as const) {
      agent.failNext("exit");
      const r = await call(tool, tool === "ediabas_job" ? { ecu: "NVE_65", job: "IDENT" } : { ecus: ["NVE_65"] });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/may have run on the car\. It was not sent again/);
      // A job lost to the engine latches the bridge (decision 2); the owner's unlatch removes the file.
      expect(r.text).toMatch(/This Mac has latched the bridge: every job is refused until the owner runs ".*unlatch" in a terminal\.$/);
      expect(agent.requests.filter((q) => q.path === path)).toHaveLength(1);
      rmSync(agent.latchPath);
    }
  });
});

describe("text budget", () => {
  const BUDGET = 60_000;

  it("a 5000-name ECU list stays under the budget and ends with the hint", async () => {
    override("GET /ediabas/ecus", () => ({
      status: 200,
      body: { ecuPath: "C:\\EDIABAS\\ECU", count: 5000, truncated: false, files: Array.from({ length: 5000 }, (_, i) => ({ name: `SGBD_NAME_${i}`, type: "prg" })) },
    }));
    const { call } = await connect();
    const r = await call("ediabas_list_ecus");
    expect(r.text.length).toBeLessThanOrEqual(BUDGET);
    expect(r.text.split("\n").at(-1)).toBe("4500 more; use filter to narrow the list.");
  });

  it("a 400-job describe stays under the budget and ends with the hint", async () => {
    override("GET /ediabas/describe", () => ({
      status: 200,
      body: {
        ecu: "BIG",
        variant: "BIG",
        jobCount: 400,
        jobs: Array.from({ length: 400 }, (_, i) => ({
          name: `STATUS_JOB_${i}`,
          comment: `Description ${i} `.padEnd(400, "x"),
          verdict: { allowed: true, rule: "allow.pattern", review: "passed" },
        })),
      },
    }));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "BIG", fromFile: false });
    expect(r.isError).toBeFalsy();
    expect(r.text.length).toBeLessThanOrEqual(BUDGET);
    expect(r.text.split("\n").at(-1)).toMatch(/^… cut at \d+ of \d+ characters\. .*filter.*job/);
  });
});

describe("ediabas_list_ecus", () => {
  it("lists groups and SGBDs", async () => {
    const { call } = await connect();
    const r = await call("ediabas_list_ecus", { filter: "e" });
    expect(r.text).toContain("Groups (grp): D_MOTOR");
    expect(r.text).toContain("SGBDs (prg): MS450DS0, NVE_65");
    expect(toolRequests()[0]!.path).toBe("/ediabas/ecus?filter=e");
  });
});

describe("ediabas_describe", () => {
  // On native ediabas_describe reads the SGBD file through the engine by default (describe-file
  // with code=true, as on the VM); ediabas_find_jobs asks for detail, not code.
  it("ediabas_find_jobs and ediabas_describe read the file with its jobs' code, for the telegram check", async () => {
    const { call } = await connect();
    await call("ediabas_find_jobs", { ecus: ["N62_TUE"], terms: ["FBD"] });
    const find = toolRequests().filter((q) => q.path.startsWith("/ediabas/describe-file"));
    expect(find.length).toBeGreaterThan(0);
    for (const q of find) expect(q.path).toContain("code=true");
    expect(find[0]!.path).toContain("detail=true");
    await call("ediabas_describe", { ecu: "N62_TUE" });
    expect(toolRequests().at(-1)!.path).toBe("/ediabas/describe-file?ecu=N62_TUE&code=true");
  });

  it("lists jobs with whether each is runnable, combining the agent's and the Mac's verdicts", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", fromFile: false });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^NVE_65: 4 jobs, 2 runnable through the bridge\./);
    expect(r.text).toContain("FS_LESEN [runnable] — Fehlerspeicher lesen");
    expect(r.text).toContain("STEUERN_X [not allowed (Mac policy rule deny.substring:STEUER)]");
    expect(r.text).toMatch(/STATUS_RUN \[needs review.*\] — Run something$/m);
    expect(r.text).toContain("STATUS_OK [runnable]");
  });

  it("describes one job, even a denied one (shape only)", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", job: "FS_LOESCHEN", fromFile: false });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^NVE_65 FS_LOESCHEN: not allowed \(Mac policy rule deny.substring:LOESCH\)/);
    expect(r.text).toContain("Arguments: none");
    expect(r.text).toContain("F_ORT_NR (long) — Index des Fehlerorts");
  });

  it("ediabas_fault_text refuses a denied ECU before sending anything", async () => {
    const { call } = await connect();
    const r = await call("ediabas_fault_text", { lookups: [{ ecu: "KGM_60", codes: ["944E"] }, { ecu: "bad name!", codes: ["944E"] }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\]/);
    expect(toolRequests()).toHaveLength(0);
  });

  it("ediabas_find_jobs refuses a denied ECU before sending", async () => {
    const { call } = await connect();
    const r = await call("ediabas_find_jobs", { ecus: ["KGM_60", "bad name!"], terms: ["FBD"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\]/);
    expect(toolRequests()).toHaveLength(0);
  });

  it("refuses a malformed name without a request", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_describe", { ecu: "../TMODE" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/shape\.ecu/);
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tediabas_describe\tjob_not_allowed\t\d+\tecu=\.\.\/TMODE\tjob=\(job list\)\trule=shape\.ecu$/);
  });

  it.each([
    ["ecu_not_found", 404, { ecu: "NOPE" }, /no SGBD or group file named NOPE.*ediabas_list_ecus/i],
    ["job_not_found", 404, { ecu: "NVE_65", job: "NOPE" }, /^\[job_not_found\] NVE_65 has no job NOPE\. .*ediabas_describe/],
    [
      "telegram_not_allowed",
      403,
      { function: "SENDECUTEL", concept: "010F", frame: "83 12 F1 14 FF FF", reason: "service" },
      // The engine never sends this code today (only this Mac's own check does, sentCheck.ts); one it did send is a refusal all the same.
      /^\[telegram_not_allowed\] The engine refused what this job would send \(SENDECUTEL, telegram 83 12 F1 14 FF FF, concept 010F, reason service\)\. The engine said: "x"\. Never retry, and do not look for another job, ECU or tool to do the same thing\. Tell the user exactly what was refused\.$/,
    ],
  ] as const)("maps %s", async (code, status, details, msg) => {
    override("GET /ediabas/describe", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NOPE", job: code === "job_not_found" ? "NOPE" : undefined, fromFile: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });

  // The engine's own wording for its errors (errors.ts).
  it.each([
    // errors.ts:220: the engine's cable_in_use names no process from details; its message is quoted.
    ["cable_in_use", 409, { processes: [{ name: "INPALOAD", pid: 4312 }, { name: "NcsDummy", pid: 77 }] }, /^\[cable_in_use\] Another program on this Mac holds the cable \(another ediabasd or kline session\)\. The engine said: "x"\. Ask the user to close it/],
    // errors.ts:655
    ["ediabas_unavailable", 503, { reason: "api32.dll missing" }, /^\[ediabas_unavailable\] The native engine \(ediabasd\) could not start EDIABAS \(api32\.dll missing\)\. Run bridge_health/],
    // errors.ts:216: the cable is this Mac's; the EDIABAS error number is not shown.
    ["cable_not_found", 502, { errorCode: 28, errorText: "IFH-0018: INITIALIZATION ERROR" }, /^\[cable_not_found\] No K\+DCAN cable is attached to this Mac\..*Do not retry until the user says it is connected\./],
    // errors.ts: the engine's own message, then run scripts/update-mac.sh.
    ["telegram_check_unavailable", 503, { reason: "gate_mismatch" }, /^\[telegram_check_unavailable\] x Tell the user to rebuild or reinstall the bridge so the server and the engine come from the same build \(from a source checkout: scripts\/update-mac\.sh\) and restart Claude \(Cmd\+Q\); nothing can be read until then\./],
  ] as const)("maps the engine's %s", async (code, status, details, msg) => {
    override("GET /ediabas/describe", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NOPE", fromFile: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });
});

// The VM's "ediabas_describe fromFile" tests (vmTools.test.ts), ported. On native the engine reads
// the SGBD file by default, as the agent does on the VM: the source line says the engine on this
// Mac read it, and nothing names the VM. fromFile: false asks the engine's own describe, which is
// how a group file is described.
describe("ediabas_describe fromFile on the engine", () => {
  const SOURCE = "(read from the SGBD file N62_TUE.prg by the engine on this Mac; nothing was sent to the car)";

  it("fromFile: true reads the file through the engine: sends lines and the tables, and no word of the VM", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", fromFile: true });
    expect(r.isError).toBeFalsy();
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("N62_TUE: 2 jobs, 1 runnable through the bridge.");
    expect(lines[1]).toBe(SOURCE);
    expect(r.text).toContain("STEUERN_BATTERIETAUSCH_REGISTRIEREN [not allowed (Mac policy rule deny.substring:STEUER)]");
    expect(r.text).toContain("Tables (read one with table): FORTTEXTE, FUMWELTTEXTE");
    expect(r.text).not.toMatch(/\bVM\b/);
    expect(toolRequests().map((q) => q.path)).toEqual(["/ediabas/describe-file?ecu=N62_TUE&code=true"]);
  });

  it("describes one job from the file through the engine", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", fromFile: true });
    expect(r.isError).toBeFalsy();
    const lines = r.text.split("\n");
    expect(lines[1]).toBe(SOURCE);
    expect(lines[2]).toMatch(/^Description: /);
    expect(r.text).toContain("F_CODE (int) — gewaehlter Fehlercode");
    const reads = toolRequests({ jobFileReads: true }).map((q) => q.path);
    expect(reads.every((p) => p.startsWith("/ediabas/describe-file?"))).toBe(true);
    expect(reads.some((p) => p.includes("job=FS_LESEN_DETAIL") && p.includes("code=true"))).toBe(true);
  });

  it("reads a table through the engine, filtered", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", fromFile: true, table: "FORTTEXTE", filter: "2DED" });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe('N62_TUE table FORTTEXTE: 1 row of 316 matching "2DED".');
    expect(r.text).not.toMatch(/\bVM\b/);
    expect(toolRequests().map((q) => q.path)).toEqual(["/ediabas/describe-file?ecu=N62_TUE&table=FORTTEXTE&filter=2DED"]);
  });

  it.each([[{ fromFile: false }], [{ job: "IDENT" }]])("refuses table with %o, without naming the VM; nothing is asked", async (extra) => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", table: "FORTTEXTE", ...extra });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("[invalid_arguments] `table` reads the SGBD file: it needs fromFile (the default) and no `job`. Nothing was sent.");
    expect(agent.requests).toHaveLength(0);
  });

  // errors.ts's sgbd_unreadable and bad_request, with "engine" for "agent".
  it.each([
    ["sgbd_unreadable", 422, "x", { ecu: "X", reason: "not an EDIABAS object file" }, /^\[sgbd_unreadable\] The engine could not read X's SGBD file \(not an EDIABAS object file\)\. Nothing was sent/],
    ["bad_request", 400, "Unknown query parameter 'x'.", { parameter: "x" }, /^\[bad_request\] The engine rejected the request as malformed \(parameter x\)/],
  ] as const)("maps the engine's %s", async (code, status, message, details, msg) => {
    override("GET /ediabas/describe-file", () => agentErr(status, code, message, details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "X" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });

  // A group file has no file of its own: the engine's describe answers it through the variant the
  // car last resolved it to, and the user is not sent to fromFile: false.
  it("a group file on the default path is described through the engine's describe, and says so", async () => {
    override("GET /ediabas/describe-file", () => agentErr(422, "sgbd_unreadable", "x", { ecu: "D_MOTOR", reason: "group_file" }));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "D_MOTOR" });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[1]).toBe("(a group file: described through the variant the car last resolved it to; no sends lines)");
    expect(r.text).not.toContain("fromFile: false");
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file", "/ediabas/describe"]);
  });

  it("is the default: no fromFile reads the file, fromFile: false asks the engine's describe", async () => {
    const { call } = await connect();
    await call("ediabas_describe", { ecu: "N62_TUE" });
    await call("ediabas_describe", { ecu: "NVE_65", fromFile: false });
    expect(toolRequests().map((q) => q.path)).toEqual(["/ediabas/describe-file?ecu=N62_TUE&code=true", "/ediabas/describe?ecu=NVE_65"]);
  });

  it("namesOnly without fromFile: false reads the file and says namesOnly was ignored", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", namesOnly: true });
    expect(r.text.split("\n")[1]).toBe("(namesOnly applies only with fromFile: false)");
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file"]);
  });

  it("namesOnly with fromFile: false asks the engine for names only and says the list is not screened", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", namesOnly: true, fromFile: false });
    expect(r.text.split("\n")[1]).toBe("(names only: not screened, verdicts by name)");
    expect(toolRequests().map((q) => q.path)).toEqual(["/ediabas/describe?ecu=NVE_65&comments=false"]);
  });
});

describe("what an ediabas_error message sends the user to check, by code", () => {
  const voltage = "ediabas_vehicle_status shows the car is awake only through a configured voltage source";
  const hint = "If the job name may be wrong, check it with ediabas_describe.";
  // ediabas_vehicle_status's battery and KL30 readings come from the cable (rehearsal,
  // 2026-11-22), so the cable, voltage and ignition codes are not pointed at it at all, and the
  // ECU-side ones only through a voltage source. No IFH code comes from a wrong job name
  // (that is SYS-0008). A null text checks the number alone (IFH runs from 10 to 59).
  it.each([
    [12, "IFH-0002: NO RESPONSE FROM INTERFACE", false, false, "The cable itself did not answer"],
    [13, "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED", false, false, "no valid echo of the request came back from the cable in time"],
    [13, null, false, false, "no valid echo of the request came back from the cable in time"],
    [17, "IFH-0007: WRONG UBATT", false, false, "stop reading the car"],
    [47, "IFH-0037: LOW UBATT", false, false, "stop reading the car"],
    [47, null, false, false, "stop reading the car"],
    [42, "IFH-0032: IGNITION IS OFF", false, false, "sees the ignition (KL15) as off"],
    [42, null, false, false, "sees the ignition (KL15) as off"],
    [19, "IFH-0009: NO RESPONSE FROM CONTROLUNIT", true, false, "this ECU did not answer"],
    [19, null, true, false, "this ECU did not answer"],
    [20, "IFH-0010: DATATRANSMISSION TO CONTROLUNIT DISTURBED", true, false, "answer was disturbed"],
    [100, "SYS-0010: INITIALIZATION ERROR", true, true, "The SGBD could not start"],
    [100, null, true, true, "The SGBD could not start"],
    [98, "SYS-0008: JOB NOT FOUND", true, true, "This often means the ECU did not answer"],
    [92, "SYS-0002: ECU OBJECT FILE NOT FOUND", true, true, "This often means the ECU did not answer"],
  ] as const)("error %i (%s)", async (errorCode, errorText, wantVoltage, wantHint, advice) => {
    const details = errorText === null ? { errorCode } : { errorCode, errorText };
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", details));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.text).toContain(advice);
    expect(r.text.includes(voltage)).toBe(wantVoltage);
    expect(r.text).not.toContain("Check ediabas_vehicle_status");
    expect(r.text.includes(hint)).toBe(wantHint);
  });

  // 16 and 48 point at the cable on this Mac, not at UTM handing it back (errors.ts:495).
  it.each([
    [16, "IFH-0006: COMMAND NOT ACCEPTED"],
    [48, "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED"],
    [48, null],
  ] as const)("error %i (%s) on the engine", async (errorCode, errorText) => {
    const details = errorText === null ? { errorCode } : { errorCode, errorText };
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", details));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.text).toContain("The cable did not accept the command: check that it is plugged into this Mac");
    expect(r.text).not.toContain("UTM");
    expect(r.text.includes(voltage)).toBe(false);
    expect(r.text).not.toContain("Check ediabas_vehicle_status");
    expect(r.text.includes(hint)).toBe(false);
  });

  it("maps numbers to EDIABAS's names by family", async () => {
    const { ediabasErrorId } = await import("../src/errors.js");
    expect([10, 59, 60, 89, 90, 119, 120, 149, 150].map((n) => ediabasErrorId(n, null))).toEqual([
      "IFH-0000", "IFH-0049", "BIP-0000", "BIP-0029", "SYS-0000", "SYS-0029", "API-0000", "API-0029", "NET-0000",
    ]);
    expect(ediabasErrorId(9, null)).toBeNull();
    expect(ediabasErrorId(48, "IFH-0038: X")).toBe("IFH-0038");
  });
});

describe("the job-name hint on ediabas_error", () => {
  const hint = "If the job name may be wrong, check it with ediabas_describe.";
  const details = { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" };

  it("is added to a failed ediabas_job run", async () => {
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", details));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.text).toContain(`error 98: SYS-0008: JOB NOT FOUND. `);
    expect(r.text.endsWith(hint)).toBe(true);
  });

  it("is added to an ediabas_jobs item", async () => {
    override("POST /ediabas/jobs", () => ({
      status: 200,
      body: { items: [{ ok: false, result: null, error: { code: "ediabas_error", message: "x", details } }] },
    }));
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "STATUS_X" }] });
    expect(r.text).toContain(hint);
  });

  it("is not added to an ediabas_describe error", async () => {
    override("GET /ediabas/describe", () => agentErr(502, "ediabas_error", "x", details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", fromFile: false });
    expect(r.text).toMatch(/^\[ediabas_error\]/);
    expect(r.text).not.toContain(hint);
  });
});

describe("keep awake", () => {
  const touches = () => {
    const spawned: string[] = [];
    return { spawned, keepAwake: new KeepAwake((cmd) => (spawned.push(cmd), { kill() {} }), () => {}) };
  };

  it("a read from a car ECU touches it", async () => {
    const t = touches();
    const { call } = await connect({ voltageSources: NVE_VOLTAGE, keepAwake: t.keepAwake });
    await call("ediabas_vehicle_status");
    expect(t.spawned.length).toBeGreaterThan(0);
  });

  it("reads from TMODE and UTILITY alone do not", async () => {
    const t = touches();
    const { call } = await connect({ keepAwake: t.keepAwake });
    await call("ediabas_vehicle_status");
    expect(t.spawned).toEqual([]);
  });
});

describe("ediabas_vehicle_status", () => {
  // On native the fixed readings and the voltage sources go in two requests (server.ts:947,
  // faults.ts:253), so a frame-gate refusal of a source cannot take the fixed readings with it.
  it("sends the fixed readings, then the voltage sources, and prints each reading's fields as returned, and per-reading errors", async () => {
    const { call, auditLines } = await connect({ voltageSources: NVE_VOLTAGE });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Ignition (UTILITY STATUS_ZUENDUNG): job status OKAY; STAT_ZUENDUNG=1");
    expect(r.text).toContain("Cable supply (UTILITY STATUS_UBATT; from the cable, not a battery reading): job status OKAY; STAT_UBATT=12480");
    expect(r.text).toContain("Voltage (NVE_65 STATUS_BORDNETZSPANNUNG): job status OKAY; STAT_SPANNUNG_WERT=12.4");
    expect(r.text).toContain("Cable KL30 (TMODE LESE_SPANNUNG_KL30; from the cable, not a battery reading): job status OKAY; SPANNUNG_KL30=12510");
    expect(r.text).toMatch(/Cable KL15 .*error: \[ediabas_error\] EDIABAS reported error 19: IFH-0009: NO RESPONSE FROM CONTROLUNIT/);
    const sent = toolRequests();
    expect(sent.map((q) => `${q.method} ${q.path}`)).toEqual(["POST /ediabas/jobs", "POST /ediabas/jobs"]);
    expect(JSON.parse(sent[0]!.body).items).toEqual([
      { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
    ]);
    expect(JSON.parse(sent[1]!.body).items).toEqual([{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }]);
    expect((await auditLines())[0]).toMatch(/\tediabas_vehicle_status\tok\t\d+\tecu=UTILITY,UTILITY,NVE_65,TMODE,TMODE\tjob=STATUS_ZUENDUNG,STATUS_UBATT,STATUS_BORDNETZSPANNUNG,LESE_SPANNUNG_KL30,LESE_SPANNUNG_KL15\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("without voltage sources sends the four fixed readings and says none are configured", async () => {
    const { call } = await connect();
    const r = await call("ediabas_vehicle_status");
    expect(r.text).toContain("Voltage sources: none configured (voltageSources in config.local.json on the Mac).");
    expect(JSON.parse(toolRequests()[0]!.body).items).toHaveLength(4);
  });

  it("a voltage source the policy refuses is logged at start-up, and the call is refused with nothing sent", async () => {
    const { call, logs } = await connect({ voltageSources: [{ ecu: "NVE_65", job: "STEUERN_X" }] });
    expect(logs).toContain(
      "config error: config.local.json voltageSources[0] (NVE_65 STEUERN_X) is refused by the job policy (rule deny.substring:STEUER). ediabas_vehicle_status refuses until it is fixed.",
    );
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\] config\.local\.json voltageSources\[0\] \(NVE_65 STEUERN_X\) is refused by the job policy \(rule deny\.substring:STEUER\)\. Nothing was sent\./);
    expect(r.text).toMatch(/fix voltageSources in config\.local\.json on the Mac/);
    expect(agent.requests.filter((q) => q.path.startsWith("/ediabas/"))).toEqual([]);
  });

  it("an installed bridge's voltage-source refusal and start-up line name its settings file", async () => {
    const bridge = "/c/bimmer-bridge/bridge.json";
    const { call, logs } = await connect({ voltageSources: [{ ecu: "NVE_65", job: "STEUERN_X" }], settingsName: bridge });
    expect(logs).toContain(
      `config error: ${bridge} voltageSources[0] (NVE_65 STEUERN_X) is refused by the job policy (rule deny.substring:STEUER). ediabas_vehicle_status refuses until it is fixed.`,
    );
    const r = await call("ediabas_vehicle_status");
    expect(r.text).toContain(`Tell the user to fix voltageSources in ${bridge} on the Mac`);
    expect(r.text).not.toContain("config.local.json");
  });

  it("a whole-request failure is the tool's error", async () => {
    override("POST /ediabas/jobs", () => agentErr(409, "cable_in_use", "INPA holds the cable.", { processes: ["INPALOAD"] }));
    const { call } = await connect();
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\]/);
  });
});

describe("approval changes", () => {
  const approvals = (entries: string[], hash: string) => ({ pinned: entries.length, ignored: 0, entries, hash });

  /** One ediabas_job call to set the baseline, then a changed list (and any other routes) for the next call. */
  const changeApprovals = async (entries: string[], routes: Record<string, Responder> = {}) => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ approvals: approvals(["NVE_65:STATUS_X@b8ae0dd9d242"], "aaaaaaaaaaaa") }) }));
    const c = await connect();
    await c.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    agent.setResponders({ ...routes, "GET /health": () => ({ status: 200, body: phase2Health({ approvals: approvals(entries, "bbbbbbbbbbbb") }) }) });
    return c;
  };

  it("on a success result the notice stays first", async () => {
    const { call } = await changeApprovals(["D_MOTOR:IDENT@7b69322a754f"]);
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^\[approvals changed\] [^\n]+\n\nNVE_65 IDENT: job status OKAY[\s\S]*\n\nCar session: [^\n]+$/);
  });

  it("refuses the job when the engine reports no policy hash (B14), and runs it with the same one", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: null }) }));
    const { call } = await connect();
    const refused = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^\[policy_mismatch\] The engine \(ediabasd-zig \S+\) reports no job policy hash/);
    expect(agent.requests.filter((q) => q.path === "/ediabas/job")).toHaveLength(0);
    const same = PolicyGuard.load().sha256!;
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: same }) }));
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
  });

  // The engine's approvals are reviewedJobs in ediabasd's config on this Mac (server.ts:324), not the VM's.
  it("an engine list of any length gives a capped notice and leaves the tool's text its budget", async () => {
    const many = Array.from({ length: 3000 }, (_, i) => `NVE_65:STATUS_${String(i).padStart(5, "0")}@b8ae0dd9d242`);
    const { call } = await changeApprovals(many);
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text.startsWith("[approvals changed] reviewedJobs in ediabasd's config on this Mac changed")).toBe(true);
    expect(r.text).toContain("NVE_65:STATUS_00000@b8ae0dd9d242");
    expect(r.text).toContain(`... and ${3000 - NOTICE_ENTRIES_MAX} more;`);
    expect(r.text).not.toContain("NVE_65:STATUS_02999@b8ae0dd9d242");
    expect(r.text).toContain("NVE_65 IDENT: job status OKAY");
    expect(r.text).not.toContain("… cut at");
  });

  it("on an engine error the error's [code] comes first, then the notice, then the car-session line", async () => {
    const { call } = await changeApprovals(["D_MOTOR:IDENT@7b69322a754f"], {
      "POST /ediabas/job": () => agentErr(409, "cable_in_use", "INPA holds the cable.", { processes: [{ name: "INPALOAD", pid: 4312 }] }),
    });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\] [^\n]+\n\n\[approvals changed\] reviewedJobs in ediabasd's config on this Mac changed since [^:]+:[^:]+:[^:]+: added D_MOTOR:IDENT@7b69322a754f; removed NVE_65:STATUS_X@b8ae0dd9d242; now 1 pinned\. Only the owner should change it\.\n\nCar session: /);
  });

  it("a call that asks the engine's health more than once keeps the notice: the drain read's three steps show it once", async () => {
    const t = Date.parse("2026-12-21T09:00:00Z");
    override("GET /health", () => ({ status: 200, body: phase2Health({ approvals: approvals([], "aaaaaaaaaaaa") }) }));
    const { call, auditLines } = await connect({ now: () => t, env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    agent.setResponders({
      "GET /health": () => ({ status: 200, body: phase2Health({ approvals: approvals(["D_MOTOR:IDENT@7b69322a754f"], "bbbbbbbbbbbb") }) }),
      "POST /ediabas/jobs": jobsResponder({ faults: { N62_TUE: [0x2ded], KGM_60: [] } }),
    });
    const r = await call("ediabas_drain_read");
    expect(r.isError).toBeFalsy();
    for (const step of [1, 2, 3]) expect(r.text).toContain(`Step ${step} done: `);
    expect(r.text.startsWith("[approvals changed] ")).toBe(true);
    expect(r.text.split("[approvals changed]")).toHaveLength(2);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_drain_read\tok\t.*\tapprovals_changed=1$/);
  });

  it("two changes seen in one call are both shown, and one seen first by the vehicle order decoder's health check is shown too", async () => {
    let n = 0;
    // The first job sets the baseline (a); the order read's own check sees b, its decoder's c.
    const lists: [string, string[]][] = [["a", []], ["b", ["NVE_65:STATUS_X@b8ae0dd9d242"]], ["c", ["D_MOTOR:IDENT@7b69322a754f"]]];
    orderCar({
      health: () => {
        const [hash, entries] = lists[Math.min(n++, 2)]!;
        return { status: 200, body: phase2Health({ approvals: approvals(entries, hash) }) };
      },
    });
    const { call, auditLines } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, vehicleOrderEcu: "CAS" });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
    expect(r.text).toContain("Vehicle order stored");
    const notices = r.text.split("\n").filter((l) => l.startsWith("[approvals changed]"));
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("added NVE_65:STATUS_X@b8ae0dd9d242; removed none");
    expect(notices[1]).toContain("added D_MOTOR:IDENT@7b69322a754f; removed NVE_65:STATUS_X@b8ae0dd9d242");
    expect((await auditLines()).at(-1)).toMatch(/\tapprovals_changed=1$/);
  });

  it("flags an engine change between two ediabas_job calls, and the audit line says so", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ approvals: approvals(["NVE_65:STATUS_X@b8ae0dd9d242"], "aaaaaaaaaaaa") }) }));
    const { call, auditLines } = await connect();
    const first = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(first.text).not.toContain("[approvals changed]");
    override("GET /health", () => ({
      status: 200,
      body: phase2Health({ approvals: approvals(["NVE_65:STATUS_X@b8ae0dd9d242", "D_MOTOR:IDENT@7b69322a754f"], "bbbbbbbbbbbb") }),
    }));
    const second = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(second.isError).toBeFalsy();
    expect(second.text.startsWith("[approvals changed] reviewedJobs in ediabasd's config on this Mac changed")).toBe(true);
    expect(second.text).toContain("D_MOTOR:IDENT@7b69322a754f");
    const lines = await auditLines();
    expect(lines[0]).not.toContain("approvals_changed");
    expect(lines[1]).toMatch(/\tediabas_job\tok\t\d+\tecu=NVE_65\tjob=IDENT\tframes=\d+(\tframesSha=[0-9a-f]{12})?\tapprovals_changed=1$/);
    const third = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(third.text).not.toContain("[approvals changed]");
  });

  // The engine's mismatch (errors.ts:105) names the engine and says to rebuild it; it has no older side.
  it("refuses every ediabas call with [policy_mismatch] when the engine's policy hash differs, and sends nothing to /ediabas/*", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: "0".repeat(64) }) }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[policy_mismatch\] The engine's \(ediabasd-zig\) job policy \(sha256 000000000000\) differs from this Mac's \([0-9a-f]{12}\)\. Nothing was sent\. They must carry the same policy\/policy\.json: rebuild or reinstall the bridge so the server and the engine come from the same build \(from a source checkout: scripts\/update-mac\.sh\) and restart Claude \(Cmd\+Q\)\./);
    for (const [tool, args] of [
      ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
      ["ediabas_read_faults", { ecus: ["NVE_65"] }],
      ["ediabas_list_ecus", {}],
      ["ediabas_describe", { ecu: "NVE_65" }],
      ["ediabas_vehicle_status", {}],
    ] as const) {
      expect((await call(tool, args)).text).toMatch(/^\[policy_mismatch\]/);
    }
    expect(agent.requests.filter((q) => q.path.startsWith("/ediabas/"))).toEqual([]);
    expect((await auditLines())[0]).toMatch(/\tediabas_job\tpolicy_mismatch\t/);
  });

  it("an engine with a newer policy version gets the same mismatch: rebuild ediabasd, no older side", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: "0".repeat(64), policyVersion: 99 }) }));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[policy_mismatch\]/);
    expect(r.text).toContain("rebuild or reinstall the bridge so the server and the engine come from the same build (from a source checkout: scripts/update-mac.sh) and restart Claude (Cmd+Q)");
    expect(r.text).not.toContain("older side");
    expect(r.text).not.toContain("Update line");
  });

  it("a health failure before an ediabas call is the tool's error, and the job is not sent", async () => {
    override("GET /health", () => agentErr(500, "internal_error", "health failed"));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[/);
    expect(agent.requests.filter((q) => q.path === "/ediabas/job")).toEqual([]);
  });
});

describe("ediabas_job", () => {
  it("runs an allowed job and formats the result sets, distances miles first", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "nve_65", job: "ident", results: "ID_BMW_NR" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("NVE_65 IDENT: job status OKAY, variant NVE_65, 300 ms, 1 result set");
    expect(r.text).toContain("  KM_STAND=100,000 mi (160,935 km)");
    expect(JSON.parse(toolRequests()[0]!.body)).toEqual({ ecu: "nve_65", job: "ident", results: "ID_BMW_NR" });
    expect((await auditLines())[0]).toMatch(/\tediabas_job\tok\t\d+\tecu=nve_65\tjob=ident\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("returns the agent's JSON with raw: true", async () => {
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", raw: true });
    const json = r.text.split("\n\nCar session: ")[0]!;
    expect(JSON.parse(json)).toMatchObject({ ecu: "NVE_65", job: "IDENT", sets: [{ KM_STAND: 160935 }] });
  });

  it.each([
    ["NVE_65", "FS_LOESCHEN", undefined, "deny.substring:LOESCH"],
    ["TMODE", "IDENT", undefined, "ecu_restricted"],
    ["NVE_65", "C_C_LESEN", undefined, "default_deny"],
    ["NVE_65", "IDENT", "gr\u00fcn", "shape.args"],
    ["NVE_65", "FS_LESEN;FS_LOESCHEN", undefined, "shape.job"],
  ])("refuses %s %s on the Mac with zero HTTP requests (%s, %s)", async (ecu, job, args, rule) => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu, job, args });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`rule ${rule}`);
    expect(r.text).toMatch(/\)\. Nothing was sent\. The bridge is read-only;/);
    expect(r.text).not.toMatch(/VM/);
    expect(r.text).toMatch(/do not look for another job, ECU or tool/);
    expect(agent.requests).toHaveLength(0);
    const line = (await auditLines())[0]!;
    expect(line).toContain("\tediabas_job\tjob_not_allowed\t");
    expect(line).toContain(`\tecu=${ecu}\t`);
    expect(line).toContain(`\trule=${rule}`);
  });

  it("refuses every ediabas_* tool with policy_unavailable when the policy cannot be loaded, with zero requests", async () => {
    const { call, logs } = await connect({ policy: brokenPolicy() });
    expect(logs.some((l) => /job policy not loaded/.test(l))).toBe(true);
    for (const [tool, args] of [
      ["ediabas_list_ecus", {}],
      ["ediabas_describe", { ecu: "NVE_65" }],
      ["ediabas_vehicle_status", {}],
      ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
      ["ediabas_read_faults", { ecus: ["NVE_65"] }],
      ["ediabas_changes", {}],
      ["ediabas_session_report", {}],
      ["ediabas_visit_report", {}],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text).toMatch(/job policy file could not be loaded/);
    }
    expect(agent.requests).toHaveLength(0);
  });

  it.each([
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "Startet\u0007 den Test", matched: ["start"] }, /matched: start\)\. Description: "Startet\s+den Test"\. The user decides/],
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "", matched: [] }, /has no description/],
    [
      "ediabas_error",
      502,
      { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" },
      /^\[ediabas_error\] (?![\s\S]*UTM)EDIABAS reported error 19: IFH-0009: NO RESPONSE FROM CONTROLUNIT\. The cable works but this ECU did not answer: the ignition is off, the module is not fitted, asleep or unpowered \(fuse pulled or supply fault\), or this SGBD does not match the module fitted\./,
    ],
    // The code in the text wins when the number is missing.
    ["ediabas_error", 502, { errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }, /The cable works but this ECU did not answer/],
    ...([
      [17, "IFH-0007: WRONG UBATT"],
      [25, "IFH-0015: UBATT ON/OFF ERROR"],
      [47, "IFH-0037: LOW UBATT"],
    ] as const).map(
      ([n, t]) =>
        [
          "ediabas_error",
          502,
          { errorCode: n, errorText: t },
          new RegExp(`^\\[ediabas_error\\] (?![\\s\\S]*ECU did not answer)EDIABAS reported error ${n}: [^.]*\\. The cable reports the battery voltage at the OBD port as wrong or low\\..*charger`),
        ] as const,
    ),
    [
      "ediabas_error",
      502,
      { errorCode: 20, errorText: "IFH-0010: DATATRANSMISSION TO CONTROLUNIT DISTURBED" },
      /EDIABAS reported error 20: IFH-0010: DATATRANSMISSION TO CONTROLUNIT DISTURBED\. The ECU's answer was disturbed: .*low battery voltage/,
    ],
    ...([
      [26, "IFH-0016: IGNITION ON/OFF ERROR"],
      [42, "IFH-0032: IGNITION IS OFF"],
    ] as const).map(
      ([n, t]) =>
        [
          "ediabas_error",
          502,
          { errorCode: n, errorText: t },
          new RegExp(`EDIABAS reported error ${n}: [^.]*\\. The cable sees the ignition \\(KL15\\) as off\\. Ask the user whether the ignition is on`),
        ] as const,
    ),
    [
      "ediabas_error",
      502,
      { errorCode: 100, errorText: "SYS-0010: INITIALIZATION ERROR" },
      /EDIABAS reported error 100: SYS-0010: INITIALIZATION ERROR\. The SGBD could not start\. Some files need the module to answer even to load or describe \(seen at the desk with the ignition off\)/,
    ],
    // A code with no advice of its own keeps the general wording.
    ["ediabas_error", 502, { errorCode: 92, errorText: "SYS-0002: ECU OBJECT FILE NOT FOUND" }, /EDIABAS reported error 92: SYS-0002: ECU OBJECT FILE NOT FOUND\. This often means the ECU did not answer/],
    [
      "ediabas_error",
      502,
      { errorCode: 92, errorText: "SYS-0002: SOMETHING", resultsUnread: true },
      /^\[ediabas_error\] The job finished but its results could not be read \(EDIABAS error 92: SYS-0002: SOMETHING\)\. Ask the user before trying again\.$/,
    ],
    ["ediabas_error", 502, { errorCode: 19, errorText: "IFH-0009", resultsUnread: false }, /^\[ediabas_error\] EDIABAS reported error 19: IFH-0009\. The cable works but this ECU did not answer/],
    ["job_timeout", 504, { timeoutSeconds: 30 }, /did not finish within 30 s/],
    ["job_not_found", 404, { ecu: "NVE_65", job: "STATUS_X" }, /^\[job_not_found\] NVE_65 has no job STATUS_X\./],
    ["job_not_found", 404, null, /^\[job_not_found\] The SGBD has no such job\./],
  ] as const)("maps the agent's %s", async (code, status, details, msg) => {
    override("POST /ediabas/job", () => agentErr(status, code, "agent message", details));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
    expect(r.text).not.toMatch(/firewall/);
    expect((await auditLines())[0]).toContain(`\t${code}\t`);
  });

  // The rows above that the VM words for itself (vmTools.test.ts), in the engine's words.
  it.each([
    // errors.ts:528, :540: "the engine" where the VM says "the agent".
    ["job_not_allowed", 403, { ecu: "NVE_65", job: "STATUS_X", rule: "deny.token:START" }, /^\[job_not_allowed\] The engine refused NVE_65 STATUS_X under its job policy \(rule deny.token:START\)/],
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "Jobbeschreibung", matched: [] }, /^(?![\s\S]*suggests)[\s\S]*description has nothing in it but a label \("Jobbeschreibung"\), so the engine cannot tell that it only reads/],
    // errors.ts:501, :507: the cable is checked on this Mac, not in UTM's USB menu.
    [
      "ediabas_error",
      502,
      { errorCode: 12, errorText: "IFH-0002: NO RESPONSE FROM INTERFACE" },
      /^\[ediabas_error\] (?![\s\S]*(ECU did not answer|UTM))EDIABAS reported error 12: IFH-0002: NO RESPONSE FROM INTERFACE\. The cable itself did not answer, so nothing reached the car: .*OBD port.*plugged into this Mac/,
    ],
    [
      "ediabas_error",
      502,
      { errorCode: 13, errorText: "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED" },
      /^\[ediabas_error\] (?![\s\S]*(ECU did not answer|D_MOTOR|identification|UTM))EDIABAS reported error 13: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED\. The exchange with the cable failed: no valid echo of the request came back from the cable in time, or the send itself failed\. .*switch is set to K-line, the ignition is on.*OBD port and plugged into this Mac.*The first read after the cable is plugged in can fail this way with everything in order\. The request may have reached the car: tell the user, and do not repeat it unless the user asks\./,
    ],
    // errors.ts:495
    [
      "ediabas_error",
      502,
      { errorCode: 16, errorText: "IFH-0006: COMMAND NOT ACCEPTED" },
      /^\[ediabas_error\] EDIABAS reported error 16: IFH-0006: COMMAND NOT ACCEPTED\. The cable did not accept the command: check that it is plugged into this Mac and firmly in the car's OBD port, and run bridge_health to see whether the engine finds it\. Otherwise the ECU did not answer/,
    ],
    [
      "ediabas_error",
      502,
      { errorCode: 48, errorText: "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED" },
      /^\[ediabas_error\] EDIABAS reported error 48: IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED\. The cable did not accept the command: check that it is plugged into this Mac/,
    ],
    // errors.ts:220: no process names from details; the engine's message is quoted.
    ["cable_in_use", 409, null, /^\[cable_in_use\] Another program on this Mac holds the cable \(another ediabasd or kline session\)\. The engine said: "agent message"\./],
    // errors.ts:216: the EDIABAS error number is not shown, and the text is the same with or without one.
    ["cable_not_found", 502, { errorCode: 28, errorText: "IFH-0018: INITIALIZATION ERROR" }, /^\[cable_not_found\] (?![\s\S]*ECU did not answer)No K\+DCAN cable is attached to this Mac\./],
    ["cable_not_found", 502, null, /^\[cable_not_found\] No K\+DCAN cable is attached to this Mac\./],
  ] as const)("maps the engine's %s", async (code, status, details, msg) => {
    override("POST /ediabas/job", () => agentErr(status, code, "agent message", details));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
    expect(r.text).not.toMatch(/firewall/);
    expect((await auditLines())[0]).toContain(`\t${code}\t`);
  });

  // errors.ts:716: "the engine said" where the VM says "the agent said".
  it.each([
    ["a BMW tool started during the request", "A BMW tool started during the request (INPALOAD pid 4312); no further jobs are started."],
    ["the time limit", "The request reached its 60 s limit before IDENT started."],
    ["an earlier job that did not stop", "An earlier job did not stop after its break; no further jobs are started."],
  ] as const)("passes the engine's reason through for a not_run (%s)", async (_why, message) => {
    override("POST /ediabas/job", () => agentErr(503, "not_run", message, null));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text.startsWith(`[not_run] Not run: the engine said: "${message}"`)).toBe(true);
    if (!/limit/.test(message)) expect(r.text).not.toMatch(/overall time limit/);
    expect((await auditLines())[0]).toContain("\tnot_run\t");
  });

  it("says not_run without a reason when the engine gave none", async () => {
    override("POST /ediabas/job", () => agentErr(503, "not_run", "", null));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[not_run\] Not run: the engine did not start this job and gave no reason\./);
  });

  // An engine is built from this checkout, so it has no "older agent": errors.ts:204's general wording.
  it("an engine's not_found is shown as the engine's error, not agent_outdated", async () => {
    override("POST /ediabas/job", () => agentErr(404, "not_found", "No such path.", null));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("[not_found] The native engine reported an error: not_found — No such path..");
    expect((await auditLines())[0]).toContain("\tnot_found\t");
  });

  it("shows what to do when the engine is stuck", async () => {
    override("POST /ediabas/job", () =>
      agentErr(503, "ediabas_unavailable", "The engine (ediabasd) starts no more jobs", {
        reason:
          'an earlier job did not stop after its break; restart Claude; the bridge is latched until the owner runs "ediabasd unlatch" in a terminal; do not run it yourself',
      }),
    );
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/did not stop after its break; restart Claude; the bridge is latched until the owner runs "ediabasd unlatch" in a terminal; do not run it yourself/);
  });
});

describe("timeoutSeconds and namesOnly", () => {
  it("ediabas_job passes timeoutSeconds, 1 to 60", async () => {
    const { call } = await connect();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", timeoutSeconds: 45 });
    expect(JSON.parse(toolRequests()[0]!.body)).toEqual({ ecu: "NVE_65", job: "IDENT", timeoutSeconds: 45 });
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", timeoutSeconds: 61 })).isError).toBe(true);
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", timeoutSeconds: 0 })).isError).toBe(true);
    expect(toolRequests()).toHaveLength(1);
  });

  it("ediabas_jobs passes timeoutSeconds for each item, as the agent's request field", async () => {
    const { call } = await connect();
    await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }], timeoutSeconds: 20 });
    expect(JSON.parse(toolRequests()[0]!.body)).toEqual({ items: [{ ecu: "NVE_65", job: "IDENT" }], timeoutSeconds: 20 });
    expect((await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }], timeoutSeconds: 61 })).isError).toBe(true);
  });

  describe("a describe the agent cut off by time", () => {
    const job = (i: number, read: boolean) => ({
      name: `STATUS_${i}`,
      comment: read ? `Status ${i} lesen` : null,
      verdict: { allowed: true, rule: "allow.pattern", review: read ? "passed" : "not_checked" },
    });
    // Answer n reads `reads[n]` of 4 descriptions; cut off while fewer than 4.
    const answers = (reads: number[]) => {
      let n = 0;
      override("GET /ediabas/describe", () => {
        const read = reads[Math.min(n++, reads.length - 1)]!;
        return {
          status: 200,
          body: {
            ecu: "BIG",
            variant: "BIG",
            jobCount: 4,
            jobs: [0, 1, 2, 3].map((i) => job(i, i < read)),
            durationMs: 60_000,
            commentsCutOff: read < 4 ? "time_limit" : null,
          },
        };
      });
    };

    it("is asked again, and the complete answer has no cut-off note", async () => {
      answers([1, 4]);
      const { call } = await connect();
      const r = await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(2);
      expect(r.text).toMatch(/^BIG: 4 jobs, 4 runnable/);
      expect(r.text).not.toContain("time limit");
    });

    it("stops after two more requests, and says what is left", async () => {
      answers([1, 2, 3, 3]);
      const { call } = await connect();
      const r = await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(3);
      expect(r.text.split("\n")[1]).toBe(
        "(1 job not screened: the engine's time limit ran out. With no module answering, each description read waits out the SGBD's start-up. " +
          "Asking again goes on from where it stopped: the engine keeps what it read.)",
      );
    });

    it("stops as soon as a repeat reads nothing new", async () => {
      answers([2, 2]);
      const { call } = await connect();
      await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(2);
    });

    it("is not repeated for another reason", async () => {
      // A reason this server has no words for (the engines send only time_limit and ediabas_stuck) is named as sent.
      override("GET /ediabas/describe", () => ({
        status: 200,
        body: { ecu: "BIG", variant: "BIG", jobCount: 1, jobs: [job(0, false)], durationMs: 5, commentsCutOff: "abandoned" },
      }));
      const { call } = await connect();
      const r = await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(1);
      expect(r.text).toContain("(1 job not screened: abandoned.)");
    });
  });

  it("ediabas_describe with namesOnly asks for no comments and says what that means", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", namesOnly: true, fromFile: false });
    expect(new URL(toolRequests()[0]!.path, "http://x").searchParams.get("comments")).toBe("false");
    expect(r.text.split("\n")[1]).toBe("(names only: not screened, verdicts by name)");
    await call("ediabas_describe", { ecu: "NVE_65", fromFile: false });
    expect(new URL(toolRequests()[1]!.path, "http://x").searchParams.has("comments")).toBe(false);
  });
});

/** Each stored line of the one session file in `folder`, as `ASKED:JOB[:args]` with its sets. */
async function storedReads(folder: string): Promise<{ key: string; sets: unknown[] }[]> {
  const files = await readdir(folder);
  expect(files).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.jsonl$/)]);
  const lines = (await readFile(join(folder, files[0]!), "utf8")).split("\n").filter((l) => l !== "");
  return lines.map((l) => JSON.parse(l) as { asked: string; job: string; args: string; sets: unknown[] }).map((r) => ({ key: `${r.asked}:${r.job}${r.args === "" ? "" : `:${r.args}`}`, sets: r.sets }));
}
const storedKeys = async (folder: string): Promise<string[]> => (await storedReads(folder)).map((r) => r.key).sort();

describe("the session log", () => {
  const sessionsDir = () => join(dir, "data", "sessions");
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const bodies = () => toolRequests().map((r) => JSON.parse(r.body).items as Record<string, unknown>[]);

  it("read_faults with details records FS_LESEN and each FS_LESEN_DETAIL", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: [0x2ded, 0x2ef4] } }));
    const { call } = await connect({ now: () => 1_000, env: withDir() });
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(r.isError).toBeFalsy();
    expect(bodies()).toHaveLength(2);
    // The first read of the session is recorded too.
    expect(await storedKeys(sessionsDir())).toEqual(["N62_TUE:FS_LESEN", "N62_TUE:FS_LESEN_DETAIL:11757", "N62_TUE:FS_LESEN_DETAIL:12020"]);
  });

  it("ediabas_job records a read, but not a trimmed one or an interface one", async () => {
    const { call } = await connect({ now: () => 1_000, env: withDir() });
    await call("ediabas_job", { ecu: "TMODE", job: "LESE_INTERFACE_TYP" });
    await call("ediabas_job", { ecu: "UTILITY", job: "STATUS_UBATT" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", results: "X" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(await storedKeys(sessionsDir())).toEqual(["NVE_65:IDENT"]);
  });

  it("last-reads.json is neither read nor written: the earlier read is a stored session's", async () => {
    const data = join(dir, "data");
    const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
    await mkdir(sessionsDir(), { recursive: true });
    // What an earlier version left: a garbled last-reads.json and a session of two days before.
    await writeFile(join(data, "last-reads.json"), "{left as it is");
    const at = "2026-12-20T10:00:00.000Z";
    await writeFile(join(sessionsDir(), "2026-12-20T10-00-00Z.json"), JSON.stringify({ reads: { [`N62_TUE:${PM1}`]: { ecu: "N62_TUE", job: PM1, args: "", at, variant: "N62_TUE", sets: [{ STAT_BATTERIELADUNG_GESAMT_WERT: 1 }] } } }));
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("D_MOTOR", PM1, [{ STAT_BATTERIELADUNG_GESAMT_WERT: 2 }], { variant: "N62_TUE" }) }));
    const { call, logs } = await connect({ now: () => Date.parse("2026-12-22T10:00:00Z"), env: { ...withDir(), EDIABAS_HISTORY_FILE: join(data, "last-reads.json") } });
    const r = await call("ediabas_job", { ecu: "D_MOTOR", job: PM1 });
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toContain("no read from an earlier visit stored");
    expect(await readFile(join(data, "last-reads.json"), "utf8")).toBe("{left as it is");
    expect((await readdir(sessionsDir())).sort()).toEqual(["2026-12-20T10-00-00Z.json", "2026-12-22T10-00-00Z.jsonl"]);
    expect(logs.filter((l) => l.includes("last-reads"))).toEqual([]);
  });
});

describe("ediabas_changes", () => {
  const sessionsDir = () => join(dir, "data", "sessions");
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const writeSession = async (file: string, faults: number[], ecu = "N62_TUE") => {
    await mkdir(sessionsDir(), { recursive: true });
    const at = `${file.slice(0, 13)}:${file.slice(14, 16)}:${file.slice(17, 19)}Z`;
    const sets = faults.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Fault ${c}` }));
    await writeFile(join(sessionsDir(), `${file}.json`), JSON.stringify({ reads: { [`${ecu}:FS_LESEN`]: { ecu, job: "FS_LESEN", args: "", at, variant: null, sets } } }));
  };

  it("compares the stored sessions without sending anything", async () => {
    await writeSession("2026-11-29T10-00-00Z", [1, 2]);
    await writeSession("2026-12-02T08-50-00Z", [2]);
    await writeSession("2026-12-02T09-00-00Z", [2, 3]);
    const { call, auditLines } = await connect({ env: withDir() });
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Comparing the read of 2026-12-02 \d\d:50:00 \(2 car sessions merged\) with 2026-11-29 \d\d:00:00\./);
    expect(r.text).toContain("    new: 0x0003 Fault 3");
    expect(r.text).toContain("    gone: 0x0001 Fault 1");
    expect(r.text).toContain("    still: 0x0002 Fault 2");
    // Not a car tool: no car-session line.
    expect(r.text).not.toContain("Car session:");
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tediabas_changes\tok\t\d+\tjob=\(changes\)$/);

    const chosen = await call("ediabas_changes", { session: "2026-12-02T08:50:00Z" });
    expect(chosen.text).toMatch(/^Comparing the car session of 2026-12-02 \d\d:50:00 with 2026-11-29 \d\d:00:00\./);
  });

  it("a read split by a pause: both halves are compared, on each side; never with each other", async () => {
    // The previous read: FS_LESEN of N62_TUE, then KGM_60 20 min later after a pause.
    await writeSession("2026-11-29T09-40-00Z", [1]);
    await writeSession("2026-11-29T10-00-00Z", [7], "KGM_60");
    // This read: N62_TUE only in the earlier half, KGM_60 only in the later one.
    await writeSession("2026-12-02T08-50-00Z", [1, 2]);
    await writeSession("2026-12-02T09-00-00Z", [7, 8], "KGM_60");
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_changes");
    expect(r.text).toMatch(/^Comparing the read of 2026-12-02 \d\d:50:00 \(2 car sessions merged\) with the read of 2026-11-29 \d\d:40:00 \(2 car sessions merged\)\./);
    expect(r.text).toMatch(/ {2}KGM_60 FS_LESEN \(2026-11-29 \d\d:00:00 → 2026-12-02 \d\d:00:00\):\n {4}new: 0x0008 Fault 8\n {4}still: 0x0007 Fault 7/);
    expect(r.text).toMatch(/ {2}N62_TUE FS_LESEN \(2026-11-29 \d\d:40:00 → 2026-12-02 \d\d:50:00\):\n {4}new: 0x0002 Fault 2\n {4}still: 0x0001 Fault 1/);
    expect(r.text).not.toMatch(/FS_LESEN not read in/);
  });

  it("a job the previous session lacks compares with an older session that has it; the car log's section; report and changes alike", async () => {
    await writeSession("2026-11-20T10-00-00Z", [5], "KGM_60");
    await writeSession("2026-11-29T10-00-00Z", [1]);
    await writeSession("2026-12-02T09-00-00Z", [1]);
    await writeSession("2026-12-02T09-10-00Z", [5, 6], "KGM_60");
    await writeFile(join(dir, "data", "car-log.json"), JSON.stringify([{ id: "e1", at: "2026-11-25T12:00:00Z", day: false, kind: "locked", added: "2026-11-25T12:00:00Z" }]));
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_changes");
    expect(r.text).toMatch(/ {2}KGM_60 FS_LESEN \(2026-11-20 \d\d:00:00 → 2026-12-02 \d\d:10:00\) \(not read in the session of 2026-11-29 \d\d:00\):\n {4}new: 0x0006 Fault 6/);
    expect(r.text).toMatch(/\n\nCar log\n {2}between the reads of 2026-11-20 \d\d:00 and 2026-12-02 \d\d:10:\n {4}2026-11-25 \d\d:00 {2}locked {2}\[e1\]\n/);
    const report = await call("ediabas_session_report");
    expect(report.text).toContain("(not read in the session of 2026-11-29");
    expect(report.text).toContain("locked  [e1]");
  });

  it("fewer than two usable sessions: says so", async () => {
    await writeSession("2026-12-02T09-00-00Z", [1]);
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Only one car session is stored/);
  });
});

describe("a session file with no usable read is not a session", () => {
  const PM1 = "STATUS_SYSTEMCHECK_PM_INFO_1";
  const OLD = "2026-12-01T10-00-00Z";
  const GOOD = "2026-12-03T10-00-00Z";
  const FAILED = "2026-12-03T10-20-00Z";
  const sessionsDir = () => join(dir, "data", "sessions");
  const iso = (file: string) => `${file.slice(0, 13)}:${file.slice(14, 16)}:${file.slice(17)}`;
  const good = async (file: string, codes: number[], charge: number) => {
    await mkdir(sessionsDir(), { recursive: true });
    const line = (job: string, sets: unknown[]) => JSON.stringify({ v: 1, at: iso(file), asked: "N62_TUE", variant: "N62_TUE", job, args: "", sets });
    await writeFile(join(sessionsDir(), `${file}.jsonl`), `${line("FS_LESEN", codes.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Fault ${c}` })))}\n${line(PM1, [{ N: charge }])}\n`);
  };
  const expectedModules = { always: ["N62_TUE"], byOption: {} };
  const live = async (now: string) => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("N62_TUE", PM1, [{ N: 3 }], { variant: "N62_TUE" }) }));
    const spy = vi.spyOn(formatEdiabas, "formatJobResult");
    const { call } = await connect({ now: () => Date.parse(now), env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    await call("ediabas_job", { ecu: "N62_TUE", job: PM1 });
    const previous = spy.mock.lastCall![1]!.previous?.sets;
    spy.mockRestore();
    return previous;
  };

  it.each([
    ["an empty file", "jsonl", ""],
    ["a torn line", "jsonl", '{"v":1,"at":"2026-12-03T10:2'],
    ["an unreadable .json", "json", "{nope"],
  ])("%s as the newest file of the visit: every view shows the visit's good session, and says what it passed over", async (_what, kind, content) => {
    await good(OLD, [1], 1);
    await good(GOOD, [1, 2], 2);
    await writeFile(join(sessionsDir(), `${FAILED}.${kind}`), content);
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules });
    const passed = /Passed over: the session file of 2026-12-03 \d\d:20:00 holds no read that can be used\./;
    const changes = (await call("ediabas_changes")).text;
    expect(changes).toMatch(/^Comparing the car session of 2026-12-03 \d\d:00:00 with 2026-12-01 \d\d:00:00\./);
    expect(changes).toContain("new: 0x0002 Fault 2");
    expect(changes).toMatch(passed);
    const report = (await call("ediabas_session_report")).text;
    expect(report).toMatch(/^# Bridge session 2026-12-03 \d\d:00:00\n/);
    expect(report).toContain("new: 0x0002 Fault 2");
    expect(report).toMatch(passed);
    const check = (await call("ediabas_module_check")).text;
    expect(check).toMatch(/^Checked: car session 2026-12-03 \d\d:00:00\n/);
    expect(check).toContain("Expected and answering (1): N62_TUE (always)");
    expect(check).toMatch(passed);
    expect((await call("ediabas_visit_report")).text).toMatch(/^Saved to /);
    // Chosen, it is no session either.
    for (const tool of ["ediabas_changes", "ediabas_session_report", "ediabas_module_check"])
      expect((await call(tool, { session: "2026-12-03T10:20:00Z" })).text, tool).toMatch(/The session file of 2026-12-03T10:20:00Z holds no read that can be used/);
    // The same visit, still: compared with the one before.
    expect(await live("2026-12-03T10:40:00Z")).toEqual([{ N: 1 }]);
  });

  it.each([
    ["an empty file", ""],
    ["a torn line", '{"v":1,"at":"2026-12-03T10:2'],
  ])("%s as the newest file of the previous visit: that visit's good session is still the earlier one", async (_what, content) => {
    await good(OLD, [1], 1);
    await good(GOOD, [1, 2], 2);
    await writeFile(join(sessionsDir(), `${FAILED}.jsonl`), content);
    await good("2026-12-10T10-00-00Z", [2, 3], 3);
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules });
    for (const tool of ["ediabas_changes", "ediabas_session_report"]) {
      const { text } = await call(tool);
      expect(text, tool).toMatch(/Comparing the car session of 2026-12-10 \d\d:00:00 with 2026-12-03 \d\d:00:00\./);
      expect(text, tool).toContain("gone: 0x0001 Fault 1");
      // Older than the one shown: nothing to say.
      expect(text, tool).not.toContain("Passed over");
    }
    expect((await call("ediabas_module_check")).text).toContain("Expected and answering (1): N62_TUE (always)");
    expect(await live("2026-12-17T10:00:00Z")).toEqual([{ N: 3 }]);
    rmSync(join(sessionsDir(), "2026-12-10T10-00-00Z.jsonl"));
    rmSync(join(sessionsDir(), "2026-12-17T10-00-00Z.jsonl"));
    expect(await live("2026-12-17T10:00:00Z")).toEqual([{ N: 2 }]);
  });

  it("no file with a usable read: says so", async () => {
    await mkdir(sessionsDir(), { recursive: true });
    await writeFile(join(sessionsDir(), `${FAILED}.jsonl`), "");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules });
    expect((await call("ediabas_changes")).text).toMatch(/^No car session is stored on this Mac yet: .*\nPassed over: /);
    expect((await call("ediabas_module_check")).text).toMatch(/^Checked: no stored car session\nPassed over: /);
  });
});

describe("ediabas_visit_report", () => {
  it("writes one HTML file, answers with its path and what it holds, and sends nothing", async () => {
    await mkdir(join(dir, "data", "sessions"), { recursive: true });
    const at = "2026-12-02T09:00:00Z";
    await writeFile(join(dir, "data", "sessions", "2026-12-02T09-00-00Z.json"), JSON.stringify({ reads: { "CAS:FS_LESEN": { ecu: "CAS", job: "FS_LESEN", args: "", at, variant: null, sets: [{ F_ORT_NR: 1, F_ORT_TEXT: "Fault 1" }] } } }));
    const { call, auditLines } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    const r = await call("ediabas_visit_report");
    expect(r.isError).toBeFalsy();
    const path = /^Saved to (.*bridge-visit-2026-12-02-\d{4}\.html)\.\n/.exec(r.text)?.[1];
    expect(await readFile(path!, "utf8")).toMatch(/^<!DOCTYPE html>[\s\S]*Fault 1/);
    expect(r.text).toContain("- OBD logs: no OBD reader is set");
    expect((await call("ediabas_visit_report", { session: "2020-01-01T00:00:00Z" })).text).toMatch(/^No car session started at 2020/);
    expect(await readdir(join(dir, "data", "captures"))).toHaveLength(1);
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tediabas_visit_report\tok\t\d+\tjob=\(visit report\)$/);
  });

  it("a captures folder that cannot be written: a config_error naming it", async () => {
    await mkdir(join(dir, "data", "sessions"), { recursive: true });
    await writeFile(join(dir, "data", "sessions", "2026-12-02T09-00-00Z.json"), JSON.stringify({ reads: { "CAS:FS_LESEN": { ecu: "CAS", job: "FS_LESEN", args: "", at: "2026-12-02T09:00:00Z", variant: null, sets: [] } } }));
    await writeFile(join(dir, "data", "captures"), "not a folder");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    expect((await call("ediabas_visit_report")).text).toMatch(/^\[config_error\] The visit report could not be saved in the captures folder /);
  });
});

describe("ediabas_session_report", () => {
  const sessionsDir = () => join(dir, "data", "sessions");
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const writeSession = async (file: string, faults: number[], ecu = "N62_TUE") => {
    await mkdir(sessionsDir(), { recursive: true });
    const at = `${file.slice(0, 13)}:${file.slice(14, 16)}:${file.slice(17, 19)}Z`;
    const sets = faults.map((c) => ({ F_ORT_NR: c, F_ORT_TEXT: `Fault ${c}` }));
    await writeFile(join(sessionsDir(), `${file}.json`), JSON.stringify({ reads: { [`${ecu}:FS_LESEN`]: { ecu, job: "FS_LESEN", args: "", at, variant: null, sets } } }));
  };

  it("returns the markdown without saving; sends nothing", async () => {
    await writeSession("2026-11-29T10-00-00Z", [1]);
    await writeSession("2026-12-02T09-00-00Z", [1, 2]);
    const { call, auditLines } = await connect({ env: withDir() });
    const r = await call("ediabas_session_report");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^# Bridge session 2026-12-02 \d\d:00:00\n/);
    expect(r.text).toContain("Fault 2");
    expect(r.text).toMatch(/## Changes since 2026-11-29 \d\d:00:00\n/);
    expect(r.text).not.toContain("Saved to");
    await expect(readdir(join(dir, "data", "captures"))).rejects.toThrow();
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tediabas_session_report\tok\t\d+\tjob=\(session report\)$/);
  });

  it("save writes to the captures folder, twice without overwriting", async () => {
    await writeSession("2026-12-02T09-00-00Z", [1]);
    const { call } = await connect({ env: withDir() });
    const a = await call("ediabas_session_report", { save: true });
    const b = await call("ediabas_session_report", { save: true });
    expect(a.text).toMatch(/^Saved to .*captures\/bridge-session-2026-12-02-\d{4}\.md\.\n\n# Bridge session/);
    expect(b.text).toMatch(/^Saved to .*bridge-session-2026-12-02-\d{4}-2\.md\./);
    expect(await readdir(join(dir, "data", "captures"))).toHaveLength(2);
  });

  it("lists the OBD logs of the same day when a reader is set, and nothing without one; no recorder is asked", async () => {
    await writeSession("2026-12-02T09-00-00Z", [1]);
    const logs = join(dir, "data", "obd-logs");
    await mkdir(logs, { recursive: true });
    const log = (name: string, started: string) =>
      writeFile(join(logs, `${name}.jsonl`), `${JSON.stringify({ type: "header", format: "bimmer-bridge-obdlog", version: 1, session: name, started, label: "warm", preset: "warmup" })}\n${JSON.stringify({ type: "end", t: started, m: 60_000, reason: "stopped by the user", samples: 0, gaps: 0 })}\n`);
    await log("same-day", "2026-12-02T09:30:00.000Z");
    await log("last-week", "2026-11-25T09:30:00.000Z");
    const without = await connect({ env: withDir() });
    expect((await without.call("ediabas_session_report")).text).not.toContain("OBD logs");

    const { call } = await connect({ env: withDir(), obdReader: { kind: "spp", path: "/dev/cu.FAKE-OBD" } });
    const r = await call("ediabas_session_report", { save: true });
    expect(r.text).toMatch(/\n## OBD logs\n\n- same-day: label warm, preset warmup, started 2026-12-02 \d\d:30:00, 01:00 long, ended\n\nSummaries: obd_log_read\.\n$/);
    expect(r.text).not.toContain("last-week");
    expect(agent.requests).toHaveLength(0);
  });

  it("a report over the text budget: the path comes first and the file holds all of it", async () => {
    await mkdir(sessionsDir(), { recursive: true });
    const sets = Array.from({ length: 1500 }, (_, i) => ({ F_ORT_NR: i + 1, F_ORT_TEXT: `Fault number ${i + 1} with some text to make the row long` }));
    await writeFile(join(sessionsDir(), "2026-12-02T09-00-00Z.json"), JSON.stringify({ reads: { "N62_TUE:FS_LESEN": { ecu: "N62_TUE", job: "FS_LESEN", args: "", at: "2026-12-02T09:00:00Z", variant: null, sets } } }));
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_session_report", { save: true });
    expect(r.text).toMatch(/^Saved to .*bridge-session-2026-12-02-\d{4}\.md\.\n\n/);
    const [file] = await readdir(join(dir, "data", "captures"));
    const saved = await readFile(join(dir, "data", "captures", file!), "utf8");
    expect(saved.length).toBeGreaterThan(60_000);
    expect(saved).toContain("Fault number 1500 ");
    expect(r.text).not.toContain("Fault number 1500 ");
  });

  it("a captures folder that cannot be written: a config_error naming the folder and the path", async () => {
    await writeSession("2026-12-02T09-00-00Z", [1]);
    // A file where the folder should be.
    await writeFile(join(dir, "data", "captures"), "not a folder");
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_session_report", { save: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[config_error\] The report could not be saved in the captures folder \S*data\/captures \(capturesDir in config\.local\.json\): /);
    expect(r.text).toContain(join(dir, "data", "captures"));
    expect(r.text).not.toContain("internal_error");
  });

  it("blocks 1 and 3 with an earlier block-3 read inside the tolerance (the previous session lacks it): about in Readings and in Changes", async () => {
    await mkdir(sessionsDir(), { recursive: true });
    const B1 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1";
    const B3 = "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3";
    const b3 = (rows: { rel: number; km: number; id: number; name: string }[]) => [
      Object.fromEntries(
        rows.flatMap((r, i) => [
          [`STAT_WECKER_CAN_ID_${i + 1}`, 0x4e0],
          [`STAT_RELATIVZEIT_BEGINN_WERT_${i + 1}`, r.rel],
          [`STAT_KM_STAND_WERT_${i + 1}`, r.km],
          [`STAT_WECKER_SG_ANZAHL_${i + 1}`, 1],
          [`STAT_WECKER_SG_ID_${i + 1}_1`, r.id],
          [`STAT_WECKER_SG_NAME_${i + 1}_1`, r.name],
        ]),
      ),
    ];
    const OLD = { rel: 199000, km: 160092, id: 0x72, name: "KBM" };
    const T1 = "2026-11-30T09:00:00Z";
    const T3 = "2026-12-02T09:00:00Z";
    // Two days on; the counter 60 s short of the clock: inside the tolerance.
    const NEW = { rel: OLD.rel + 2 * 86_400 - 60, km: 160100, id: 0x27, name: "PGS" };
    const rd = (ecu: string, job: string, at: string, sets: unknown[]) => ({ ecu, job, args: "", at, variant: null, sets });
    const file = (start: string, reads: Record<string, unknown>) => writeFile(join(sessionsDir(), `${start.replace(/:/g, "-")}.json`), JSON.stringify({ reads }));
    await file(T1, { [`KGM_60:${B3}`]: rd("KGM_60", B3, T1, b3([OLD])) });
    // The previous session has no block 3: the comparison falls back to the one of T1.
    await file("2026-12-01T09:00:00Z", { "N62_TUE:FS_LESEN": rd("N62_TUE", "FS_LESEN", "2026-12-01T09:00:00Z", []) });
    await file(T3, {
      [`KGM_60:${B1}`]: rd("KGM_60", B1, T3, [{ STAT_VERURSACHER_1: 0x27, STAT_RELATIVZEIT_WERT_1: NEW.rel - 40, STAT_KM_STAND_WERT_1: NEW.km }]),
      [`KGM_60:${B3}`]: rd("KGM_60", B3, T3, b3([NEW, OLD])),
      "N62_TUE:FS_LESEN": rd("N62_TUE", "FS_LESEN", T3, []),
    });
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_session_report");
    expect(r.isError).toBeFalsy();
    const minute = (ms: number) => localTime(new Date(ms)).slice(0, 16);
    const t3 = Date.parse(T3);
    const [changes, readings] = r.text.split(/\n## Readings\n/);
    const section = (job: string) => readings!.split(`### KGM_60 ${job}`)[1]!.split("\n### ")[0]!;
    expect(section(B3)).toMatch(new RegExp(`^\\| 1\\* \\| .* \\| about ${minute(t3)} \\|$`, "m"));
    expect(section(B1)).toMatch(new RegExp(`^\\| 1 \\| .* \\| about ${minute(t3 - 40_000)} \\|$`, "m"));
    expect(readings).not.toContain("no later than");
    expect(readings).not.toContain("block 3 is not in this call");
    expect(changes).toContain(`    about ${minute(t3)}  PGS`);
    expect(changes).toContain("(not read in the session of 2026-12-01");
  });

  it("a read split by a pause: the report shows the reads of both halves", async () => {
    await writeSession("2026-11-29T10-00-00Z", [1]);
    await writeSession("2026-12-02T08-50-00Z", [1, 2]);
    await writeSession("2026-12-02T09-00-00Z", [7], "KGM_60");
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_session_report");
    expect(r.text).toMatch(/^# Bridge session 2026-12-02 \d\d:00:00\n\nOne read with the car sessions of 2026-12-02 \d\d:50:00 \(started less than 6 h before it\)/);
    expect(r.text).toContain("### N62_TUE");
    expect(r.text).toContain("### KGM_60");
    expect(r.text).toContain("Fault 2");
    expect(r.text).toContain("Fault 7");
    expect(r.text).toMatch(/Comparing the read of 2026-12-02 \d\d:50:00 \(2 car sessions merged\) with 2026-11-29/);
    // With no earlier read to compare, both halves still show.
    await rm(join(sessionsDir(), "2026-11-29T10-00-00Z.json"));
    const alone = await call("ediabas_session_report");
    expect(alone.text).toContain("Fault 2");
    expect(alone.text).toContain("Fault 7");
  });

  it("no session stored, or an unknown one: says so", async () => {
    const { call } = await connect({ env: withDir() });
    expect((await call("ediabas_session_report")).text).toMatch(/^No car session is stored/);
    await writeSession("2026-12-02T09-00-00Z", [1]);
    expect((await call("ediabas_session_report", { session: "2020-01-01T00:00:00Z" })).text).toMatch(/^No car session started at 2020/);
  });
});

describe("ediabas_jobs", () => {
  const items = (r: { body: string }) => JSON.parse(r.body).items;

  it("runs several jobs in one request and prints one block per item in order", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_jobs", {
      jobs: [
        { ecu: "NVE_65", job: "IDENT" },
        { ecu: "D_MOTOR", job: "FS_LESEN", results: "F_ORT_NR" },
        { ecu: "NVE_65", job: "STATUS_X", args: "1;2" },
      ],
    });
    expect(r.isError).toBeFalsy();
    const reqs = toolRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.path).toBe("/ediabas/jobs");
    expect(items(reqs[0]!)).toEqual([
      { ecu: "NVE_65", job: "IDENT" },
      { ecu: "D_MOTOR", job: "FS_LESEN", results: "F_ORT_NR" },
      { ecu: "NVE_65", job: "STATUS_X", args: "1;2" },
    ]);
    expect(r.text).toMatch(/^3 of 3 ran\.\n\nNVE_65 IDENT: job status OKAY/);
    expect(r.text.indexOf("D_MOTOR FS_LESEN:")).toBeGreaterThan(r.text.indexOf("NVE_65 IDENT:"));
    expect(r.text.indexOf("NVE_65 STATUS_X:")).toBeGreaterThan(r.text.indexOf("D_MOTOR FS_LESEN:"));
    expect((await auditLines())[0]).toMatch(/\tediabas_jobs\tok\t\d+\tecu=NVE_65,D_MOTOR,NVE_65\tjob=IDENT,FS_LESEN,STATUS_X\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("shows a failed item as its [code] line and counts what ran", async () => {
    override("POST /ediabas/jobs", (q) => ({
      status: 200,
      body: {
        items: (q.body as { items: { ecu: string; job: string }[] }).items.map((it) =>
          it.ecu === "BAD"
            ? { ok: false, result: null, error: { code: "job_not_found", message: "x", details: { ecu: "BAD", job: it.job } } }
            : { ok: true, result: jobResult(it.ecu, it.job, [{ A: 1 }]), error: null },
        ),
        durationMs: 5,
      },
    }));
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "BAD", job: "IDENT" }] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^1 of 2 ran\./);
    expect(r.text).toContain("\n\nBAD IDENT: [job_not_found] BAD has no job IDENT.");
  });

  it("a batch item whose results could not be read is not blamed on the ECU", async () => {
    override("POST /ediabas/jobs", () => ({
      status: 200,
      body: {
        items: [{ ok: false, result: null, error: { code: "ediabas_error", message: "x", details: { errorCode: 92, errorText: "SYS-0002", resultsUnread: true } } }],
        durationMs: 5,
      },
    }));
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
    expect(r.text).toContain(
      "\n\nNVE_65 IDENT: [ediabas_error] The job finished but its results could not be read (EDIABAS error 92: SYS-0002). Ask the user before trying again.",
    );
    expect(r.text).not.toMatch(/did not answer|cable/i);
  });

  it("returns the agent's JSON per item with raw: true", async () => {
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }], raw: true });
    const [, json] = r.text.split("\n\n");
    expect(JSON.parse(json!)).toMatchObject({ ecu: "NVE_65", job: "IDENT" });
  });

  it("refuses the whole call on the Mac if any item is refused, with zero requests", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "NVE_65", job: "FS_LOESCHEN" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\] Refused by the job policy: NVE_65 FS_LOESCHEN/);
    expect(r.text).toMatch(/\)\. Nothing was sent\. The bridge is read-only;/);
    expect(r.text).not.toMatch(/VM/);
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tjob_not_allowed\t\d+\tecu=NVE_65,NVE_65\tjob=IDENT,FS_LOESCHEN\trule=deny\.substring:LOESCH$/);
  });

  it("refuses arguments that fail the policy's shape check, with zero requests", async () => {
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT", args: "gr\u00fcn" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("rule shape.args");
    expect(agent.requests).toHaveLength(0);
  });

  it("rejects 21 items, and none, by the schema", async () => {
    const { call } = await connect();
    expect((await call("ediabas_jobs", { jobs: Array.from({ length: 21 }, () => ({ ecu: "NVE_65", job: "IDENT" })) })).isError).toBe(true);
    expect((await call("ediabas_jobs", { jobs: [] })).isError).toBe(true);
    expect(agent.requests).toHaveLength(0);
  });

  it("returns isError when the request fails as a whole", async () => {
    override("POST /ediabas/jobs", () => agentErr(409, "cable_in_use", "x", null));
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\]/);
  });
});

describe("ediabas_read_faults", () => {
  // errors.ts:716: "the engine said".
  it("names the BMW tool that stopped a batch midway, in the engine's words, instead of blaming the time limit", async () => {
    override("POST /ediabas/jobs", (q) => {
      const items = (q.body as { items: { ecu: string; job: string }[] }).items;
      return {
        status: 200,
        body: {
          items: items.map((it, i) =>
            i === 0
              ? { ok: true, result: jobResult(it.ecu, it.job, [{ JOB_STATUS: "OKAY" }]), error: null }
              : {
                  ok: false,
                  result: null,
                  error: { code: "not_run", message: "A BMW tool started during the request (INPALOAD pid 4312); no further jobs are started.", details: null },
                },
          ),
          durationMs: 5,
        },
      };
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "D_MOTOR"] });
    expect(r.text).toMatch(/D_MOTOR\n  Fault memory: error: \[not_run\] Not run: the engine said: "A BMW tool started during the request \(INPALOAD pid 4312\)/);
    expect(r.text).not.toMatch(/overall time limit/);
  });

  // errors.ts:216: the engine's cable_not_found is the cable missing from this Mac.
  it("shows the engine's cable_not_found as a per-ECU error, not as the ECU failing to answer", async () => {
    override("POST /ediabas/jobs", (q) => {
      const items = (q.body as { items: { ecu: string; job: string }[] }).items;
      return {
        status: 200,
        body: {
          items: items.map(() => ({
            ok: false,
            result: null,
            error: { code: "cable_not_found", message: "x", details: { errorCode: 28, errorText: "IFH-0018: INITIALIZATION ERROR" } },
          })),
          durationMs: 5,
        },
      };
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65"] });
    expect(r.text).toMatch(/NVE_65\n  Fault memory: error: \[cable_not_found\] No K\+DCAN cable is attached to this Mac\./);
    expect(r.text).not.toMatch(/ECU did not answer/);
  });

  // errors.ts:220: the engine names no process.
  it("returns isError when the first request fails as a whole (the engine's cable in use)", async () => {
    override("POST /ediabas/jobs", () => agentErr(409, "cable_in_use", "x", { processes: [{ name: "INPALOAD", pid: 4312 }] }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\] Another program on this Mac holds the cable/);
    expect(toolRequests()).toHaveLength(1);
  });

  it("when the engine fails the second request, prints the first and shows the error for the rest", async () => {
    let n = 0;
    const ok = jobsResponder();
    override("POST /ediabas/jobs", (q) => (++n === 2 ? agentErr(409, "cable_in_use", "x", { processes: [{ name: "WinKFP", pid: 9 }] }) : ok(q)));
    const ecus = Array.from({ length: 12 }, (_, i) => `ECU_${i}`);
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus, includeInfoMemory: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/ECU_9\n  Fault memory: 2 entries/);
    expect(r.text).toMatch(/ECU_10\n  Fault memory: error: \[cable_in_use\] Another program on this Mac holds the cable/);
    expect(r.text).toMatch(/ECU_11\n  Fault memory: error: [^\n]+\n  Info memory: error: \[cable_in_use\] Another program on this Mac/);
  });

  it("reads FS_LESEN per ECU in one request and prints one fault table per ECU", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "D_MOTOR"] });
    expect(r.isError).toBeFalsy();
    const reqs = toolRequests();
    expect(reqs).toHaveLength(1);
    expect(JSON.parse(reqs[0]!.body)).toEqual({ items: [{ ecu: "NVE_65", job: "FS_LESEN" }, { ecu: "D_MOTOR", job: "FS_LESEN" }] });
    expect(r.text).toMatch(/^Fault memory for 2 ECUs \(FS_LESEN\):/);
    expect(r.text).toContain("\nNVE_65\n  Fault memory: 2 entries\n  1. 0xA752  Synthetic fault A");
    expect(r.text).toContain('present/stored: "Fault currently present" (F_VORHANDEN 0x01, the module\'s words, not translated) | symptom: "Signal too low" (F_SYMPTOM 0x02) | frequency: 3 | logged at (module odometer): 100,000 mi (160,935 km)');
    expect(r.text).toContain("conditions: Engine speed = 820 1/min; Coolant temperature = 90 degC");
    expect(r.text).toContain("\n\nD_MOTOR\n  Fault memory: 2 entries");
    expect((await auditLines())[0]).toMatch(/\tediabas_read_faults\tok\t\d+\tecu=NVE_65,D_MOTOR\tjob=FS_LESEN\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("chunks 20 ECUs with info memory into two requests of 20 items", async () => {
    const ecus = Array.from({ length: 20 }, (_, i) => `ECU_${i}`);
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus, includeInfoMemory: true });
    expect(r.isError).toBeFalsy();
    const reqs = toolRequests();
    expect(reqs).toHaveLength(2);
    const first = JSON.parse(reqs[0]!.body).items;
    const second = JSON.parse(reqs[1]!.body).items;
    expect(first).toHaveLength(20);
    expect(second).toHaveLength(20);
    expect(first.slice(0, 2)).toEqual([{ ecu: "ECU_0", job: "FS_LESEN" }, { ecu: "ECU_0", job: "IS_LESEN" }]);
    expect(second.at(-1)).toEqual({ ecu: "ECU_19", job: "IS_LESEN" });
    expect(r.text).toContain("Fault memory for 20 ECUs (FS_LESEN and IS_LESEN)");
    expect(r.text).toMatch(/ECU_19[^\n]*\n  Fault memory: 2 entries[\s\S]*Info memory: no faults stored\./);
  });

  it("rejects more than 20 ECUs without a request", async () => {
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: Array.from({ length: 21 }, (_, i) => `E${i}`) });
    expect(r.isError).toBe(true);
    expect(toolRequests()).toHaveLength(0);
  });

  it("refuses the whole call on the Mac if any ECU is refused, with zero requests", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "TMODE"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/TMODE FS_LESEN \(rule ecu_restricted/);
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines())[0]).toMatch(/\tjob_not_allowed\t\d+\tecu=NVE_65,TMODE\tjob=FS_LESEN\trule=ecu_restricted$/);
  });

  it("shows a per-ECU error in that ECU's place and still prints the others", async () => {
    override("POST /ediabas/jobs", (q) => {
      const items = (q.body as { items: { ecu: string; job: string }[] }).items;
      return {
        status: 200,
        body: {
          items: items.map((it) =>
            it.ecu === "BAD"
              ? { ok: false, result: null, error: { code: "ediabas_error", message: "x", details: { errorCode: 19, errorText: "IFH-0009" } } }
              : it.ecu === "GONE"
                ? { ok: false, result: null, error: { code: "not_run", message: "x", details: null } }
                : { ok: true, result: jobResult(it.ecu, it.job, [{ JOB_STATUS: "OKAY" }]), error: null },
          ),
          durationMs: 5,
        },
      };
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "BAD", "GONE"] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("NVE_65\n  Fault memory: no faults stored.");
    expect(r.text).toMatch(/BAD\n  Fault memory: error: \[ediabas_error\] EDIABAS reported error 19: IFH-0009/);
    expect(r.text).toMatch(/GONE\n  Fault memory: error: \[not_run\] Not run/);
  });

  it("says an info memory that did not read may be missing, not that the module failed", async () => {
    override("POST /ediabas/jobs", (q) => {
      const items = (q.body as { items: { ecu: string; job: string }[] }).items;
      return {
        status: 200,
        body: {
          items: items.map((it) =>
            it.job === "IS_LESEN" || it.ecu === "NOFS"
              ? { ok: false, result: null, error: { code: "ediabas_error", message: "EDIABAS job failed: SYS-0008: JOB NOT FOUND", details: { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" } } }
              : { ok: true, result: jobResult(it.ecu, it.job, [{ JOB_STATUS: "OKAY" }]), error: null },
          ),
          durationMs: 5,
        },
      };
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "NOFS"], includeInfoMemory: true });
    expect(r.text).toContain(
      "NVE_65\n  Fault memory: no faults stored.\n  Info memory: not read ([ediabas_error] EDIABAS job failed: SYS-0008: JOB NOT FOUND). Many modules have no info memory (no IS_LESEN job); ediabas_describe NVE_65 shows whether this one has it.",
    );
    expect(r.text).not.toContain("NVE_65 has no job");
    // A missing FS_LESEN is a plain ediabas_error with the run hint (no way to tell it from a silent ECU).
    expect(r.text).toMatch(/NOFS\n  Fault memory: error: \[ediabas_error\] EDIABAS reported error 98: SYS-0008: JOB NOT FOUND\..*If the job name may be wrong, check it with ediabas_describe\./);
  });

  it("reads a repeated ECU once", async () => {
    const { call } = await connect();
    await call("ediabas_read_faults", { ecus: ["NVE_65", "nve_65"] });
    expect(JSON.parse(toolRequests()[0]!.body).items).toHaveLength(1);
  });
});

describe("car session line", () => {
  const LINE = /\n\nCar session: (\d+ min )?\d+ s since the first read from the car \(aim to finish within 10 min\)\.$/;

  it("ends every car-facing result once a read from the car succeeded, and no other", async () => {
    const clock = { t: 0 };
    const { call } = await connect({ now: () => clock.t, voltageSources: NVE_VOLTAGE });
    const first = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(first.text).toMatch(/\n\nCar session: 0 s since the first read from the car \(aim to finish within 10 min\)\.$/);
    clock.t = 250_000;
    expect((await call("ediabas_read_faults", { ecus: ["NVE_65"] })).text).toMatch(/Car session: 4 min 10 s since/);
    expect((await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] })).text).toMatch(LINE);
    expect((await call("ediabas_vehicle_status")).text).toMatch(LINE);
    for (const [tool, args] of [
      ["ediabas_describe", { ecu: "NVE_65" }],
      ["ediabas_list_ecus", {}],
      ["bridge_health", {}],
    ] as const) {
      expect((await call(tool, args)).text, tool).not.toMatch(/Car session/);
    }
  });

  it("is not started by TMODE or UTILITY, or by a failed read", async () => {
    const { call } = await connect({ now: () => 0, voltageSources: NVE_VOLTAGE });
    expect((await call("ediabas_job", { ecu: "TMODE", job: "LESE_INTERFACE_TYP" })).text).not.toMatch(/Car session/);
    expect((await call("ediabas_job", { ecu: "UTILITY", job: "STATUS_UBATT" })).text).not.toMatch(/Car session/);
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009" }));
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).text).not.toMatch(/Car session/);
    // The stub's vehicle status has one voltage read from NVE_65: that is a read from the car.
    expect((await call("ediabas_vehicle_status")).text).toMatch(/Car session: 0 s/);
  });
});

describe("ediabas_read_faults details", () => {
  const bodies = () => toolRequests().map((r) => JSON.parse(r.body).items as Record<string, unknown>[]);

  it("sends one FS_LESEN_DETAIL request for the codes found and prints each detail under its fault", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: [0x2ded, 0x2ef4], DME: [] } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE", "DME"], details: true });
    expect(r.isError).toBeFalsy();
    const reqs = bodies();
    expect(reqs).toHaveLength(2);
    expect(reqs[1]).toEqual([
      { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "11757" },
      { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "12020" },
    ]);
    expect(r.text).toMatch(/1\. 0x2DED  Fault 11757\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*       conditions: Verweildauer des Ruhestroms innerhalb 80-200mA = 45 min/);
    expect(r.text).toContain("frequency: 4");
    expect(r.text).toContain("F_CODE was sent as the decimal of the code (11757 for 0x2DED); if an SGBD wants it in hex, the detail says so as an error.");
  });

  it("sends no second request when FS_LESEN returned no faults", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { DME: [] } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["DME"], details: true });
    expect(r.isError).toBeFalsy();
    expect(bodies()).toHaveLength(1);
    expect(r.text).not.toContain("F_CODE was sent");
    expect(r.text).not.toContain("detail:");
  });

  it("details at most 20 codes and names the rest", async () => {
    const codes = Array.from({ length: 21 }, (_, i) => 0x1000 + i);
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: codes } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(bodies()[1]).toHaveLength(20);
    expect(r.text).toContain("Not detailed (over 20 in one call): 0x1014");
  });

  it("shows a detail error under its fault and keeps the summary row", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: [0x2ded] }, detailFails: [0x2ded] }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(r.text).toMatch(/1\. 0x2DED  Fault 11757\n(?:     [^\n]*\n)*     detail: error: /);
  });

  it("details a code once when FS_LESEN lists it twice", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: [0x2ded, 0x2ded] } }));
    const { call } = await connect();
    await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(bodies()[1]).toHaveLength(1);
  });

  it("refuses before anything is sent when the policy refuses FS_LESEN_DETAIL", async () => {
    const real = PolicyGuard.load();
    const policy = Object.create(real) as PolicyGuard;
    policy.evaluate = (item) => (item.job === "FS_LESEN_DETAIL" ? { allowed: false, rule: "test" } : real.evaluate(item)) as ReturnType<PolicyGuard["evaluate"]>;
    const { call } = await connect({ policy });
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("[job_not_allowed]");
    expect(toolRequests()).toHaveLength(0);
  });

  it("details with info memory runs IS_LESEN_DETAIL per info code", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { KGM_60: [] }, info: { KGM_60: [0x9448, 0x9449] } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["KGM_60"], includeInfoMemory: true, details: true });
    expect(r.isError).toBeFalsy();
    const reqs = bodies();
    expect(reqs).toHaveLength(2);
    expect(reqs[1]).toEqual([
      { ecu: "KGM_60", job: "IS_LESEN_DETAIL", args: "37960" },
      { ecu: "KGM_60", job: "IS_LESEN_DETAIL", args: "37961" },
    ]);
    expect(r.text).toMatch(/Info memory: 2 entries\n  1\. 0x9448[^\n]*\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*  2\. 0x9449[^\n]*\n(?:     [^\n]*\n)*     detail:\n/);
  });

  it("info details count against the same cap after fault details", async () => {
    const faults = Array.from({ length: 19 }, (_, i) => 0x1000 + i);
    override("POST /ediabas/jobs", jobsResponder({ faults: { KGM_60: faults }, info: { KGM_60: [0x9448, 0x9449, 0x944a] } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["KGM_60"], includeInfoMemory: true, details: true });
    const second = bodies()[1]!;
    expect(second).toHaveLength(20);
    expect(second.filter((x) => x.job === "FS_LESEN_DETAIL")).toHaveLength(19);
    expect(second.filter((x) => x.job === "IS_LESEN_DETAIL")).toHaveLength(1);
    expect(r.text).toContain("Info not detailed (over 20 in one call): 0x9449, 0x944A");
  });

  it("a refused IS_LESEN_DETAIL stops the call before anything is sent", async () => {
    const real = PolicyGuard.load();
    const policy = Object.create(real) as PolicyGuard;
    policy.evaluate = (item) => (item.job === "IS_LESEN_DETAIL" ? { allowed: false, rule: "test" } : real.evaluate(item)) as ReturnType<PolicyGuard["evaluate"]>;
    const { call } = await connect({ policy });
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], includeInfoMemory: true, details: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("[job_not_allowed]");
    expect(toolRequests()).toHaveLength(0);
  });

  it("two ECUs: each detail prints under its own ECU and row, and an ECU whose IS_LESEN errored gets no IS_LESEN_DETAIL", async () => {
    const base = jobsResponder({ faults: { KGM_60: [0x1000], N62_TUE: [0x2000] }, info: { KGM_60: [0x9448] } });
    override("POST /ediabas/jobs", (r) => {
      const reply = base(r) as { status: number; body: { items: Record<string, unknown>[] } };
      const items = (r.body as { items: { ecu: string; job: string }[] }).items;
      reply.body.items = reply.body.items.map((o, i) =>
        items[i]!.ecu === "N62_TUE" && items[i]!.job === "IS_LESEN"
          ? { ok: false, result: null, error: { code: "ediabas_error", message: "x", details: { errorCode: 98, errorText: "SYS-0008: JOB NOT FOUND" } } }
          : o,
      );
      return reply;
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["KGM_60", "N62_TUE"], includeInfoMemory: true, details: true });
    expect(bodies()[1]!.map((x) => `${x.ecu} ${x.job} ${x.args}`)).toEqual(["KGM_60 FS_LESEN_DETAIL 4096", "N62_TUE FS_LESEN_DETAIL 8192", "KGM_60 IS_LESEN_DETAIL 37960"]);
    const [kgm, n62] = r.text.split("\nN62_TUE\n");
    expect(kgm).toMatch(/Fault memory: 1 entry\n  1\. 0x1000[^\n]*\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*  Info memory: 1 entry\n  1\. 0x9448[^\n]*\n(?:     [^\n]*\n)*     detail:/);
    expect(n62).toMatch(/Fault memory: 1 entry\n  1\. 0x2000[^\n]*\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*  Info memory: not read/);
  });

  it("no info details without includeInfoMemory", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { KGM_60: [0x1000] }, info: { KGM_60: [0x9448] } }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["KGM_60"], details: true });
    expect(bodies()[1]!.map((x) => x.job)).toEqual(["FS_LESEN_DETAIL"]);
    expect(r.text).not.toContain("IS_LESEN");
  });

  it("without details sends today's requests and prints no detail", async () => {
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65"] });
    expect(bodies()).toHaveLength(1);
    expect(r.text).not.toContain("detail:");
  });

  const ok = jobsResponder;
  const twoCalls = (second: Responder, first = ok({ faults: { N62_TUE: [0x2ded] } })): Responder => {
    let n = 0;
    return (r) => (n++ === 0 ? first(r) : second(r));
  };

  it("sends no detail request when FS_LESEN is an item error", async () => {
    override("POST /ediabas/jobs", (r) => {
      const items = (r.body as { items: unknown[] }).items;
      return { status: 200, body: { items: items.map(() => ({ ok: false, result: null, error: { code: "ediabas_error", message: "failed", details: { errorCode: 98, errorText: "x" } } })), durationMs: 5 } };
    });
    const { call } = await connect();
    await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(bodies()).toHaveLength(1);
  });

  it("sends no detail request when FS_LESEN has a job status other than OKAY", async () => {
    override("POST /ediabas/jobs", (r) => {
      const items = (r.body as { items: { ecu: string; job: string }[] }).items;
      return { status: 200, body: { items: items.map((it) => ({ ok: true, result: jobResult(it.ecu, it.job, [{ F_ORT_NR: 0x2ded }], { jobStatus: "ERROR_ECU_INCORRECT_LEN" }), error: null })), durationMs: 5 } };
    });
    const { call } = await connect();
    await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(bodies()).toHaveLength(1);
  });

  it("sends no detail request when the FS_LESEN request fails as a whole", async () => {
    override("POST /ediabas/jobs", () => agentErr(500, "internal_error", "boom", null));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(r.isError).toBe(true);
    expect(bodies()).toHaveLength(1);
  });

  it("splits the 20-code cap across ECUs in report order and prints each detail under its own fault", async () => {
    const a = Array.from({ length: 15 }, (_, i) => 0x1000 + i);
    const b = Array.from({ length: 7 }, (_, i) => 0x2000 + i);
    const base = ok({ faults: { N62_TUE: a, DME: b } });
    // the detail's logged value is its own code, so each detail can be matched to its fault
    override("POST /ediabas/jobs", (r) => {
      const reply = base(r) as { status: number; body: { items: { result: { job: string; sets: Record<string, unknown>[] } }[] } };
      const items = (r.body as { items: { args?: string }[] }).items;
      reply.body.items.forEach((it, i) => {
        if (it.result.job === "FS_LESEN_DETAIL") it.result.sets[0]!.F_UW1_WERT = Number(items[i]!.args);
      });
      return reply;
    });
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE", "DME"], details: true });
    const reqs = bodies();
    expect(reqs).toHaveLength(2);
    expect(reqs[1]).toEqual([
      ...a.map((c) => ({ ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: String(c) })),
      ...b.slice(0, 5).map((c) => ({ ecu: "DME", job: "FS_LESEN_DETAIL", args: String(c) })),
    ]);
    const second = r.text.slice(r.text.indexOf("DME"));
    expect(r.text).toMatch(/0x1000  Fault 4096\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*       conditions: [^\n]* = 4096 min/);
    expect(second).toMatch(/0x2004  Fault 8196\n(?:     [^\n]*\n)*     detail:\n(?:       [^\n]*\n)*       conditions: [^\n]* = 8196 min/);
    expect(second).toContain("Not detailed (over 20 in one call): 0x2005, 0x2006");
    expect(r.text.slice(0, r.text.indexOf("DME"))).not.toContain("Not detailed");
  });

  it("shows detail: error under every fault when the detail request fails as a whole, keeping the summary rows", async () => {
    override("POST /ediabas/jobs", twoCalls(() => agentErr(500, "internal_error", "boom", null), ok({ faults: { N62_TUE: [0x2ded, 0x2ef4] } })));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(bodies()).toHaveLength(2);
    expect(r.text).toContain("0x2DED  Fault 11757");
    expect(r.text).toContain("0x2EF4  Fault 12020");
    expect((r.text.match(/detail: error:/g) ?? []).length).toBe(2);
  });
});

describe("expectedSilent modules", () => {
  const silent = [{ ecu: "PGS_65_2", reason: "fuse F36 pulled for the drain test" }];

  // The engine's error keeps its details (engineError), so isNoAnswerError sees resultsUnread: a
  // job whose results were lost on a listed module is an error, not "as expected".
  it("ediabas_job keeps the error when the engine says the results were not read", async () => {
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT", resultsUnread: true }));
    const { call } = await connect({ expectedSilent: silent });
    const r = await call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("as expected");
  });
  const line = "not answering, as expected: fuse F36 pulled for the drain test (expectedSilent in the settings file)";
  const noAnswer = (code: number, text: string) => ({ ok: false, result: null, error: { code: "ediabas_error", message: "x", details: { errorCode: code, errorText: text } } });
  const answer = (ecu: string, item: unknown) => (r: Parameters<Responder>[0]) => {
    const items = (r.body as { items: { ecu: string; job: string }[] }).items;
    const base = jobsResponder()(r) as { status: number; body: { items: unknown[] } };
    return { status: 200, body: { items: base.body.items.map((x, i) => (items[i]!.ecu === ecu ? item : x)) } };
  };

  it("ediabas_read_faults prints the line for PGS_65_2 and still the table for KGM_60", async () => {
    override("POST /ediabas/jobs", answer("PGS_65_2", noAnswer(19, "IFH-0009: NO RESPONSE FROM CONTROLUNIT")));
    const { call } = await connect({ expectedSilent: silent });
    const r = await call("ediabas_read_faults", { ecus: ["PGS_65_2", "KGM_60"] });
    expect(r.text).toContain(`PGS_65_2\n  Fault memory: ${line}`);
    expect(r.text).not.toContain("ignition is on");
    expect(r.text).toContain("KGM_60\n  Fault memory: ");
    expect(r.text).toContain("Synthetic fault A");
  });

  it("ediabas_job returns the line as ordinary text with the car-session footer", async () => {
    const { call } = await connect({ expectedSilent: silent });
    await call("ediabas_job", { ecu: "KGM_60", job: "FS_LESEN" });
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }));
    const r = await call("ediabas_job", { ecu: "pgs_65_2", job: "FS_LESEN" });
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(line)).toBe(true);
    expect(r.text).toContain("Car session:");
  });

  it("ediabas_job keeps the error for another code and for an unlisted module", async () => {
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 16, errorText: "IFH-0006: X" }));
    const { call } = await connect({ expectedSilent: silent });
    const r = await call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
    expect(r.isError).toBe(true);
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: X" }));
    const r2 = await call("ediabas_job", { ecu: "NVE_65", job: "FS_LESEN" });
    expect(r2.isError).toBe(true);
  });

  it("ediabas_jobs and a voltage source print the line too", async () => {
    override("POST /ediabas/jobs", answer("PGS_65_2", noAnswer(19, "IFH-0009: NO RESPONSE")));
    const { call } = await connect({ expectedSilent: silent, voltageSources: [{ ecu: "PGS_65_2", job: "STATUS_X" }] });
    const j = await call("ediabas_jobs", { jobs: [{ ecu: "PGS_65_2", job: "STATUS_X" }] });
    expect(j.text).toContain(`PGS_65_2 STATUS_X: ${line}`);
    const v = await call("ediabas_vehicle_status");
    expect(v.text).toContain(`Voltage (PGS_65_2 STATUS_X): ${line}`);
  });
});

describe("a module the car log has unpowered", () => {
  const dataDir = () => join(dir, "data");
  const NOW = Date.parse("2026-12-20T22:30:00Z");
  const logFile = async (events: unknown[]) => {
    await mkdir(dataDir(), { recursive: true });
    await writeFile(join(dataDir(), "car-log.json"), JSON.stringify(events));
  };
  const F51 = { id: "e1", at: "2026-12-16", day: true, kind: "fuse_out", item: "F51", modules: ["DWA_E65"], added: "2026-12-21T00:40:11Z" };
  const noAnswer = { ok: false, result: null, error: { code: "ediabas_error", message: "x", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } } };
  const silentDwa = (r: Parameters<Responder>[0]) => {
    const items = (r.body as { items: { ecu: string; job: string }[] }).items;
    const base = jobsResponder()(r) as { status: number; body: { items: unknown[] } };
    return { status: 200, body: { items: base.body.items.map((x, i) => (items[i]!.ecu === "DWA_E65" ? noAnswer : x)) } };
  };

  it("ediabas_read_faults prints the log's reason; a settings entry for the same module wins", async () => {
    await logFile([F51]);
    override("POST /ediabas/jobs", silentDwa);
    const { call } = await connect({ now: () => NOW, env: { EDIABAS_DATA_DIR: dataDir() } });
    const r = await call("ediabas_read_faults", { ecus: ["DWA_E65", "KGM_60"] });
    expect(r.text).toContain("DWA_E65\n  Fault memory: not answering, as expected: F51 out since 2026-12-16 (car log)\n");
    const settings = await connect({ now: () => NOW, env: { EDIABAS_DATA_DIR: dataDir() }, expectedSilent: [{ ecu: "DWA_E65", reason: "alarm unplugged" }] });
    const s = await settings.call("ediabas_read_faults", { ecus: ["DWA_E65"] });
    expect(s.text).toContain("Fault memory: not answering, as expected: alarm unplugged (expectedSilent in the settings file)");
    expect(s.text).not.toContain("car log");
  });

  it("a fuse put back (fuse_in) or an unusable log: the module's error prints as usual", async () => {
    override("POST /ediabas/jobs", silentDwa);
    await logFile([F51, { id: "e2", at: "2026-12-18T10:00:00Z", day: false, kind: "fuse_in", item: "F51", added: "2026-12-18T10:00:00Z" }]);
    const back = await (await connect({ now: () => NOW, env: { EDIABAS_DATA_DIR: dataDir() } })).call("ediabas_read_faults", { ecus: ["DWA_E65"] });
    expect(back.text).not.toContain("as expected");
    await writeFile(join(dataDir(), "car-log.json"), "{not json");
    const broken = await connect({ now: () => NOW, env: { EDIABAS_DATA_DIR: dataDir() } });
    const b = await broken.call("ediabas_read_faults", { ecus: ["DWA_E65"] });
    expect(b.isError).toBeFalsy();
    expect(b.text).not.toContain("as expected");
    expect(broken.logs.some((l) => l.includes("car-log.json is not valid JSON"))).toBe(true);
  });
});

describe("battery guard", () => {
  const low = (r: Parameters<Responder>[0]) => {
    const base = jobsResponder()(r) as { status: number; body: { items: unknown[] } };
    const items = (r.body as { items: { ecu: string }[] }).items;
    const lowItem = { ok: true, result: jobResult("NVE_65", "STATUS_BORDNETZSPANNUNG", [{ STAT_BORDNETZSPANNUNG_WERT: 11.94 }]), error: null };
    return { status: 200, body: { items: base.body.items.map((x, i) => (items[i]!.ecu === "NVE_65" ? lowItem : x)) } };
  };
  const warning = "WARNING: battery 11.94 V (NVE_65 STATUS_BORDNETZSPANNUNG) is below 12.2 V";

  it("ediabas_vehicle_status and ediabas_jobs start with the warning; the session line carries the Ah estimate", async () => {
    override("POST /ediabas/jobs", low);
    const { call } = await connect({ voltageSources: NVE_VOLTAGE, battery: { warnBelowVolts: 12.2, ignitionOnAmps: 15 } });
    const v = await call("ediabas_vehicle_status");
    expect(v.text.startsWith(warning)).toBe(true);
    expect(v.text).toMatch(/Ah used at an assumed 15 A with the ignition on \(battery.ignitionOnAmps\)\.$/);
    const j = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }] });
    expect(j.text.startsWith(warning)).toBe(true);
  });

  it("ediabas_job starts with the warning; without battery settings there is none", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("NVE_65", "STATUS_BORDNETZSPANNUNG", [{ STAT_BORDNETZSPANNUNG_WERT: 11.94 }]) }));
    const a = await connect({ battery: { warnBelowVolts: 12.2 } });
    expect((await a.call("ediabas_job", { ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" })).text.startsWith(warning)).toBe(true);
    const b = await connect();
    const r = await b.call("ediabas_job", { ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" });
    expect(r.text).not.toContain("WARNING: battery");
    expect(r.text).not.toContain("Ah used");
  });
});

describe("ediabas_watch", () => {
  const sessionsDir = () => join(dir, "data", "sessions");
  const jobPosts = () => toolRequests().filter((r) => r.path === "/ediabas/job");
  /** Each job answer moves the fake clock by a second, so a 1 s interval needs no real waiting. */
  const ticking = (clock: { t: number }, sets: (i: number) => Reply) => {
    let i = 0;
    return () => {
      clock.t += 1_000;
      return sets(i++);
    };
  };
  const ok = (sets: Record<string, unknown>[], job = "STATUS_TASTE"): Reply => ({ status: 200, body: jobResult("NVE_65", job, sets) });

  it("each run extends the car session; only the last read is stored", async () => {
    const clock = { t: 0 };
    override("POST /ediabas/job", ticking(clock, (i) => ok([{ STAT_TASTE: i < 2 ? 0 : 1, JOB_STATUS: "OKAY" }])));
    const record = vi.spyOn(SessionLog.prototype, "record");
    const spawned: string[] = [];
    const keepAwake = new KeepAwake((cmd) => (spawned.push(cmd), { kill() {} }), () => {}, () => clock.t);
    const { call, auditLines } = await connect({ now: () => clock.t, keepAwake, env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 3 });
    expect(r.isError).toBeFalsy();
    expect(jobPosts()).toHaveLength(3);
    // Each run carries its own short job timeout.
    expect(jobPosts().map((p) => (JSON.parse(p.body) as { timeoutSeconds?: number }).timeoutSeconds)).toEqual([10, 10, 10]);
    expect(r.text).toMatch(/^NVE_65 STATUS_TASTE: job status OKAY/);
    expect(r.text).toContain("  STAT_TASTE=0\n");
    expect(r.text).toContain("(1 read without change)\n+00:02 STAT_TASTE 0 → 1\nRan 3 times in 3 s.\n\nCar session: 2 s since the first read from the car");
    // Only the last read is saved, with its value.
    expect(record).toHaveBeenCalledTimes(1);
    expect(await storedReads(sessionsDir())).toEqual([{ key: "NVE_65:STATUS_TASTE", sets: [{ STAT_TASTE: 1, JOB_STATUS: "OKAY" }] }]);
    expect(spawned.length).toBeGreaterThan(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_watch\tok\t\d+\tecu=NVE_65\tjob=STATUS_TASTE\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("stops at the first error midway: what it had, the [code], and no further send", async () => {
    const clock = { t: 0 };
    override(
      "POST /ediabas/job",
      ticking(clock, (i) => (i === 1 ? agentErr(409, "cable_in_use", "INPA holds the cable.") : ok([{ STAT_TASTE: 0 }]))),
    );
    const { call } = await connect({ now: () => clock.t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 10 });
    expect(r.isError).toBeFalsy();
    expect(jobPosts()).toHaveLength(2);
    expect(r.text).toMatch(/\nStopped at \+00:01: \[cable_in_use\] [^\n]*\nRan 2 times in 2 s\.\n\nCar session: /);
  });

  it("stops at a non-OKAY job status: the reads so far, the stop line, no further send", async () => {
    const clock = { t: 0 };
    const nack = (i: number): Reply => ({ status: 200, body: jobResult("NVE_65", "STATUS_TASTE", [{ STAT_TASTE: i }], { jobStatus: "ERROR_ECU_NACK" }) });
    override("POST /ediabas/job", ticking(clock, (i) => (i === 2 ? nack(i) : ok([{ STAT_TASTE: i }]))));
    const { call } = await connect({ now: () => clock.t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 10 });
    expect(r.isError).toBeFalsy();
    expect(jobPosts()).toHaveLength(3);
    expect(r.text).toContain("+00:02 job status OKAY → ERROR_ECU_NACK\n");
    expect(r.text).toMatch(/\nStopped at \+00:02: job status ERROR_ECU_NACK\nRan 3 times in 3 s\./);
  });

  it("a non-OKAY job status on the first read: the read and the stop line, not an error", async () => {
    const clock = { t: 0 };
    override("POST /ediabas/job", ticking(clock, () => ({ status: 200, body: jobResult("NVE_65", "STATUS_TASTE", [{ STAT_TASTE: 0 }], { jobStatus: "ERROR_ARGUMENT" }) })));
    const { call } = await connect({ now: () => clock.t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 10 });
    expect(r.isError).toBeFalsy();
    expect(jobPosts()).toHaveLength(1);
    expect(r.text).toMatch(/^NVE_65 STATUS_TASTE: job status ERROR_ARGUMENT/);
    expect(r.text).toMatch(/\nStopped at \+00:00: job status ERROR_ARGUMENT\nRan 1 time in 1 s\./);
  });

  it("an error on the first run is the tool's error", async () => {
    override("POST /ediabas/job", () => agentErr(409, "cable_in_use", "INPA holds the cable."));
    const { call } = await connect();
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 10 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\]/);
    expect(jobPosts()).toHaveLength(1);
  });

  it("refuses a history job and TMODE before sending", async () => {
    const { call } = await connect();
    for (const [ecu, job] of [
      ["KGM_60", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1"],
      ["n62_tue", "status_systemcheck_pm_info_2"],
      // A group name that resolves to N62_TUE does not slip through.
      ["D_MOTOR", "STATUS_SYSTEMCHECK_PM_INFO_1"],
      ["TMODE", "LESE_SPANNUNG_KL30"],
      ["UTILITY", "STATUS_UBATT"],
    ] as const) {
      const r = await call("ediabas_watch", { ecu, job });
      expect(r.isError, `${ecu} ${job}`).toBe(true);
      expect(r.text).toMatch(/^\[invalid_arguments\]/);
    }
    expect(agent.requests.filter((r) => r.path === "/health")).toHaveLength(0);
    expect(toolRequests()).toHaveLength(0);
  });

  it("refused by the policy: nothing sent", async () => {
    const { call, auditLines } = await connect();
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "FS_LOESCHEN" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\]/);
    expect(agent.requests.filter((r) => r.path === "/health")).toHaveLength(0);
    expect(toolRequests()).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_watch\tjob_not_allowed\t/);
  });

  it("a low battery in any read: the warning once, at the top", async () => {
    const clock = { t: 0 };
    override("POST /ediabas/job", ticking(clock, (i) => ok([{ STAT_BORDNETZSPANNUNG_WERT: i === 1 ? 11.9 : 12.4 }], "STATUS_BORDNETZSPANNUNG")));
    const { call } = await connect({ now: () => clock.t, battery: { warnBelowVolts: 12.2 } });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG", intervalSeconds: 1, durationSeconds: 3 });
    expect(r.text.startsWith("WARNING: battery 11.9 V (NVE_65 STATUS_BORDNETZSPANNUNG) is below 12.2 V")).toBe(true);
    expect(r.text.match(/WARNING: battery/g)).toHaveLength(1);
  });
});

/** Made up (no real car's order): a "stream" is any text with characters above 0x7F; the decoded text is in the decoder's field order. */
const ORDER_STREAM = "A\u0081b\u00ff";
const ORDER_DECODED = "E99_#0101*ZZ11%0B00&AAAA$1AA$2BB";
/** Answers for a car whose CAS holds ORDER_STREAM and the offline decoder FA: `read` overrides C_FA_LESEN's answer, `decode` the decoder's, `onJob` runs on every job. */
function orderCar(o: { read?: () => Reply | null; decode?: () => Reply | null; onJob?: (b: { ecu: string; job: string }) => void; describeFile?: Responder; health?: Responder } = {}): void {
  agent.setResponders({
    "POST /ediabas/job": (r) => {
      const b = r.body as { ecu: string; job: string };
      o.onJob?.(b);
      if (b.job === "C_FA_LESEN") return o.read?.() ?? { status: 200, body: jobResult(b.ecu, b.job, [{ FAHRZEUGAUFTRAG: ORDER_STREAM, SPEICHER_STATUS: "BELEGT", JOB_STATUS: "OKAY" }]) };
      if (b.ecu === "FA") return o.decode?.() ?? { status: 200, body: jobResult("FA", b.job, [{ JOB_STATUS: "OKAY", STANDARD_FA: ORDER_DECODED }]) };
      if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
    },
    ...(o.describeFile ? { "GET /ediabas/describe-file": o.describeFile } : {}),
    ...(o.health ? { "GET /health": o.health } : {}),
  });
}
/** A describe-file answer whose code for `ecu:job` sends $31 30 (the telegram gate refuses it); every other job reads. */
const latchingFile =
  (latching: string): Responder =>
  (r) => {
    const ecu = (r.query.get("ecu") ?? "").toUpperCase();
    const job = (r.query.get("job") ?? "").toUpperCase();
    const code = `${ecu}:${job}` === latching ? sendingCode([0x84, 0x12, 0xf1, 0x31, 0x30, 0x00, 0x10]) : sendingCode([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]);
    const body = { ecu, variant: ecu, file: `${ecu}.prg`, source: "file", job, comment: "Synthetic", descriptionHash: null, verdict: { allowed: true, rule: "allow.global", review: "not_required" }, arguments: [], results: [], code, durationMs: 4 };
    return { status: 200, body };
  };
/** An order stored by an earlier read from the car (made up). */
const EARLIER_ORDER = { version: 1, ecu: "CAS", readAt: "2026-11-30T08:00:00.000Z", order: { chassis: "E98", options: ["1AA"], eWords: [], hWords: [], unparsed: [] } };

describe("ediabas_sweep", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const modules: ExpectedModules = { always: ["CAS"], byOption: { "672": ["CDC_E65"] } };
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = jobBodies;
  /** A 12.4 V battery, a fault on CAS, none on CDC_E65; `fsLesen` overrides the FS_LESEN answer. The order is copiedFa(). */
  const car = (fsLesen?: (ecu: string) => Reply | null) => {
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        if (b.job === "FS_LESEN") {
          const o = fsLesen?.(b.ecu);
          if (o) return o;
          const sets = b.ecu === "CAS" ? [{ F_ORT_NR: 0xa0b4, F_ORT_TEXT: "Synthetic", F_VORHANDEN_TEXT: "Fault currently present" }, { JOB_STATUS: "OKAY" }] : [{ JOB_STATUS: "OKAY" }];
          return { status: 200, body: jobResult(b.ecu, b.job, sets) };
        }
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
  };

  it("refuses with config_error without battery.sweepStopBelowVolts; nothing is sent", async () => {
    car();
    const { call, auditLines } = await connect({ now: () => NOW, env: withDir(), expectedModules: modules });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[config_error\] battery\.sweepStopBelowVolts/);
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_sweep\tconfig_error\t/);
  });

  it.each(["ediabas_sweep", "ediabas_census"])("%s: a group that waited 60 s behind another tool's jobs is not sent late: its own budget stop, nothing marked, and the next call goes on", async (tool) => {
    car();
    const clock = { t: NOW };
    const batches: { ecus: string[]; at: number; within: unknown }[] = [];
    const { call, auditLines } = await connect({ now: () => clock.t, battery, env: withDir(), expectedModules: { always: ["CAS"], byOption: {} } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    // What was asked of the engine's client, each queued as it is asked.
    const health = vi.spyOn(NativeClient.prototype, "health");
    const jobs = vi.spyOn(NativeClient.prototype, "runJobs");
    const asked = (spy: { mock: { calls: unknown[] } }, n: number) => vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(n), { timeout: 4000, interval: 5 });
    let other: Promise<{ isError?: boolean }> | null = null;
    agent.beforeAnswer((r) => {
      const b = r.body as { job?: string; items?: { ecu: string }[]; startWithinSeconds?: number };
      if (r.path === "/ediabas/job" && b.job === "STATUS_IBS_MESSWERTE" && other === null) {
        // Asked while the run's voltage read is out: its health check is queued right behind that read.
        const before = health.mock.calls.length;
        other = call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
        return asked(health, before + 1);
      }
      // The run then reads the group's file for its pre-flight; while that is out the other tool's
      // batch is queued, so the run's group comes after it.
      if (r.path.startsWith("/ediabas/describe-file") && other !== null && batches.length === 0) return asked(jobs, 1);
      if (r.path !== "/ediabas/jobs") return;
      batches.push({ ecus: b.items!.map((i) => i.ecu), at: (clock.t - NOW) / 1000, within: b.startWithinSeconds });
      // The other tool's request takes 60 s; the group's early check passed before: it is queued.
      if (batches.length === 1) return asked(jobs, 2).then(() => void (clock.t += 60_000));
    });
    const r = await call(tool, { budgetSeconds: 25 });
    expect((await other!).isError).toBeFalsy();
    expect(batches).toEqual([{ ecus: ["NVE_65"], at: 0, within: undefined }]);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`Stopped: time budget — call ${tool} again.`);
    const state = JSON.parse(await readFile(join(dataDir(), tool === "ediabas_sweep" ? "sweep.json" : "census.json"), "utf8")) as { done: object; stopped: object };
    expect(state.done).toEqual({});
    expect(state.stopped).toMatchObject({ reason: "time budget", final: false });
    // The two calls end together: either line may be the last.
    expect((await auditLines()).join("\n")).toMatch(new RegExp(`\\t${tool}\\tok\\t`));
    // Not latched, not lost: the next call reads the module.
    await call(tool, { budgetSeconds: 25 });
    expect(batches[1]).toEqual({ ecus: ["CAS"], at: 60, within: 15 });
  });

  it("an installed bridge's refusals name its settings file, not config.local.json", async () => {
    car();
    const bridge = "/c/bimmer-bridge/bridge.json";
    const noVolts = await (await connect({ now: () => NOW, env: withDir(), expectedModules: modules, settingsName: bridge })).call("ediabas_sweep");
    expect(noVolts.text).toMatch(/^\[config_error\] battery\.sweepStopBelowVolts is not set in \/c\/bimmer-bridge\/bridge\.json: /);
    const noModules = await (await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: [], byOption: {} }, settingsName: bridge })).call("ediabas_census");
    expect(noModules.text).toMatch(/^\[config_error\] expectedModules in \/c\/bimmer-bridge\/bridge\.json lists no module/);
    expect(`${noVolts.text}${noModules.text}`).not.toContain("config.local.json");
    expect(agent.requests).toHaveLength(0);
  });

  it("refuses with no car session: no job is sent", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] The sweep starts only during a car session/);
    expect(jobPosts()).toHaveLength(0);
  });

  it("releases the lock when a call fails", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    const a = await call("ediabas_sweep");
    expect(a.text).toMatch(/^\[invalid_arguments\] The sweep starts only during a car session/);
    const b = await call("ediabas_sweep");
    expect(b.text).toMatch(/^\[invalid_arguments\] The sweep starts only during a car session/);
  });

  it("refuses budgetSeconds above 30; nothing is sent", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep", { budgetSeconds: 31 });
    expect(r.isError).toBe(true);
    expect(jobPosts()).toHaveLength(1);
  });

  // Ported from the VM's tests (vmTools.test.ts) with the order from copiedFa(). Its line is
  // vehicleOrder.ts:158's "Vehicle order from the copied fa.trc (…)", not :155's "fa.trc from NCS Expert".
  it("refuses with config_error with an empty expected list; nothing is sent", async () => {
    // The VM test's other half (no data folder) has no engine form: on native the data folder
    // always has a default (config.ts:801).
    car();
    const b = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: [], byOption: {} } });
    const e = await b.call("ediabas_sweep");
    expect(e.text).toMatch(/^\[config_error\] .*expectedModules/);
    expect(agent.requests).toHaveLength(0);
  });

  it("a module the car log has unpowered is still swept; when it does not answer, its line says why", async () => {
    car((ecu) => (ecu === "CDC_E65" ? agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }) : null));
    await mkdir(dataDir(), { recursive: true });
    await writeFile(join(dataDir(), "car-log.json"), JSON.stringify([{ id: "e1", at: "2026-12-01T10:00:00Z", day: false, kind: "fuse_out", item: "F40", modules: ["CDC_E65"], added: "2026-12-01T10:00:00Z" }]));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toContain("CDC_E65 FS_LESEN");
    expect(r.text).toContain(`CDC_E65: silent (no answer), expected: F40 out since ${localTime(new Date("2026-12-01T10:00:00Z")).slice(0, 16)} (car log)`);
    expect(r.text).not.toContain("skipped");
  });

  it("sweeps both modules from the copied order, records them in the session, and prints the module check", async () => {
    car();
    const { call, auditLines } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job} ${p.timeoutSeconds}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE 10", "CAS FS_LESEN 10", "CDC_E65 FS_LESEN 10"]);
    expect(r.text).toContain("Battery (STAT_UBATT_IBS_WERT): 12.4 V");
    expect(r.text).toContain('CAS: 1 fault (0xA0B4 "Fault currently present")');
    expect(r.text).toContain("CDC_E65: no faults");
    expect(r.text).toContain("Swept 2 of 2 (0 left).");
    expect(r.text).toContain("ediabas_session_report");
    expect(r.text).toContain(`Vehicle order from the copied fa.trc (${join(dir, "fa.trc")}), written`);
    expect(r.text).toContain("Expected and answering (2): CAS (always), CDC_E65 ($672)");
    expect(r.text).toMatch(/\n\nCar session: /);
    expect(await storedKeys(join(dataDir(), "sessions"))).toEqual(["CAS:FS_LESEN", "CDC_E65:FS_LESEN", "N62_TUE:STATUS_IBS_MESSWERTE", "NVE_65:IDENT"]);
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { sessions: string[]; stopped: { final: boolean } };
    expect(state.sessions).toEqual(["2026-12-02T10:00:00Z"]);
    expect(state.stopped.final).toBe(true);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_sweep\tok\t\d+\tjob=\(sweep\)\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("(d) census: true asks IDENT in the same pass; when done the module check, then the census table and a Stored: line; census.json is not written", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep", { census: true });
    expect(r.isError).toBeFalsy();
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN", "CAS IDENT", "CDC_E65 IDENT"]);
    expect(r.text).toContain('CAS: 1 fault (0xA0B4 "Fault currently present"); IDENT: answered');
    expect(r.text).toContain("CDC_E65: no faults; IDENT: answered");
    const check = r.text.indexOf("Expected and answering (2)");
    const table = r.text.indexOf("| Module | ID_BMW_NR |");
    const files = await readdir(join(dataDir(), "census"));
    expect(files).toHaveLength(1);
    const stored = r.text.indexOf(`Stored: ${join(dataDir(), "census", files[0]!)}`);
    expect(check).toBeGreaterThan(0);
    expect(table).toBeGreaterThan(check);
    expect(stored).toBeGreaterThan(table);
    expect(r.text).toContain("Changes since the previous census: no earlier census stored.");
    await expect(readFile(join(dataDir(), "census.json"), "utf8")).rejects.toThrow();
    const rec = JSON.parse(await readFile(join(dataDir(), "census", files[0]!), "utf8")) as Record<string, unknown>;
    expect(Object.keys(rec).sort()).toEqual(["CAS", "CDC_E65"]);
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { census?: boolean };
    expect(state.census).toBe(true);
  });

  it("(e) a resumed sweep keeps its own census value; a differing argument prints the note", async () => {
    let t = NOW;
    let stepMs = 6000;
    agent.setResponders({
      "POST /ediabas/job": (q) => {
        t += stepMs;
        const b = q.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
    agent.useClock(() => t);
    const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    // 6 s a job, 20 s budget: the voltage and CAS's FS_LESEN; CDC_E65's comes back not_run.
    const first = await call("ediabas_sweep", { census: true, budgetSeconds: 20 });
    expect(first.text).toContain("CAS: no faults; IDENT: not asked (budget)");
    expect(first.text).toContain("Stopped: time budget");
    stepMs = 0;
    const before = jobPosts().length;
    const second = await call("ediabas_sweep", { census: false });
    expect(second.isError).toBeFalsy();
    expect(second.text).toContain("This sweep was started with the census. Call with restart: true to change that.");
    const posts = jobPosts().slice(before).map((p) => `${p.ecu} ${p.job}`);
    expect(posts).toContain("CAS IDENT");
    expect(posts).toContain("CDC_E65 IDENT");
    expect(posts).not.toContain("CAS FS_LESEN");
    expect(second.text).toContain("CAS: IDENT: answered");
    expect(second.text).toContain("| Module | ID_BMW_NR |");
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { census?: boolean };
    expect(state.census).toBe(true);
  });

  it("(e) a sweep started without the census says so when census: true is given on resume", async () => {
    let t = NOW;
    let stepMs = 6000;
    agent.setResponders({
      "POST /ediabas/job": (q) => {
        t += stepMs;
        const b = q.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
    agent.useClock(() => t);
    const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_sweep", { budgetSeconds: 20 });
    expect(first.text).toContain("Stopped: time budget");
    stepMs = 0;
    const before = jobPosts().length;
    const second = await call("ediabas_sweep", { census: true });
    expect(second.text).toContain("This sweep was started without the census. Call with restart: true to change that.");
    expect(jobPosts().slice(before).some((p) => p.job === "IDENT")).toBe(false);
    expect(second.text).not.toContain("| Module | ID_BMW_NR |");
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as Record<string, unknown>;
    expect(state).not.toHaveProperty("census");
  });

  it("an engine without startWithinSeconds rejects the first group's request: the exact stop line, nothing marked, final", async () => {
    agent.setResponders({
      "POST /ediabas/job": (q) => {
        const b = q.body as { ecu: string; job: string };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      },
      // Every jobs request of the module loop carries startWithinSeconds, so an older engine rejects each.
      "POST /ediabas/jobs": () => oldEngine(),
    });
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Swept 0 of 2 (2 left).");
    expect(r.text).toContain(`Stopped: [bad_request] ${OLD_ENGINE_TEXT} (CAS, CDC_E65 FS_LESEN) — final: the engine may be older than this server: update both together, then call ediabas_sweep with restart: true.`);
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { done: Record<string, unknown>; stopped: { final: boolean } };
    expect(state.done).toEqual({});
    expect(state.stopped.final).toBe(true);
  });

  it("an engine that rejects the sweep's jobs request as bad_request: a final stop, not finished, no census stored, the audit outcome bad_request", async () => {
    agent.setResponders({
      "POST /ediabas/job": (q) => {
        const b = q.body as { ecu: string; job: string };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      },
      "POST /ediabas/jobs": (q) =>
        (q.body as { items: { job: string }[] }).items.some((it) => it.job === "IDENT") ? oldEngine() : jobsResponder()(q),
    });
    const { call, auditLines } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep", { census: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Swept 2 of 2 (0 left).");
    expect(r.text).toContain(`Stopped: [bad_request] ${OLD_ENGINE_TEXT} (CAS, CDC_E65 IDENT) — final: the engine may be older than this server: update both together, then call ediabas_sweep with restart: true.`);
    expect(r.text).not.toContain("Sweep finished");
    expect(r.text).not.toContain("| Module | ID_BMW_NR |");
    await expect(readdir(join(dataDir(), "census"))).rejects.toThrow();
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { stopped: { final: boolean; reason: string } };
    expect(state.stopped.final).toBe(true);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_sweep\tbad_request\t/);
    // Stopped for good: the next plain call is refused, nothing sent.
    const before = jobPosts().length;
    const again = await call("ediabas_sweep");
    expect(again.text).toMatch(/^\[invalid_arguments\] The last sweep stopped for good at /);
    expect(jobPosts()).toHaveLength(before);
  });

  it("after a final stop on job_timeout, a plain call is refused (nothing sent); restart: true starts a new sweep", async () => {
    car((ecu) => (ecu === "CAS" ? agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 }) : null));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_sweep");
    expect(first.isError).toBeFalsy();
    expect(first.text).toMatch(/Stopped: .*job_timeout.*restart: true/);
    // CAS and CDC_E65 went as one jobs request; after CAS's job_timeout (a job that did not stop) the
    // engine starts no further item: CDC_E65 is not run and stays to do, with no line.
    expect(jobPosts().filter((p) => p.job === "FS_LESEN").map((p) => p.ecu)).toEqual(["CAS", "CDC_E65"]);
    expect(JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")).done.CDC_E65).toBeUndefined();
    expect(first.text).not.toContain("CDC_E65:");
    car();
    const before = jobPosts().length;
    const second = await call("ediabas_sweep");
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/^\[invalid_arguments\] .*job_timeout.*call ediabas_sweep with restart: true once the cause is dealt with\. Nothing was sent\./s);
    expect(second.text).toContain(localTime(new Date(NOW)));
    expect(jobPosts()).toHaveLength(before);
    const third = await call("ediabas_sweep", { restart: true });
    expect(third.isError).toBeFalsy();
    expect(jobPosts().slice(before).filter((p) => p.job === "FS_LESEN").map((p) => p.ecu)).toEqual(["CAS", "CDC_E65"]);
    expect(third.text).toContain("Swept 2 of 2 (0 left).");
  });

  it("after a finished sweep, a plain call starts a new one", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect((await call("ediabas_sweep")).text).toContain("Swept 2 of 2 (0 left).");
    const again = await call("ediabas_sweep");
    expect(again.isError).toBeFalsy();
    expect(jobPosts().filter((p) => p.job === "FS_LESEN")).toHaveLength(4);
  });

  it("refuses a second call while one is still running (nothing sent), and runs again once it has finished", async () => {
    car();
    // The first sweep's CAS FS_LESEN waits in the engine until released: the call is still running.
    const { reached, release } = holdJob((b) => b.ecu === "CAS" && b.job === "FS_LESEN");
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = call("ediabas_sweep");
    await reached;
    const posted = jobPosts().length;
    const second = await call("ediabas_sweep", { restart: true });
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/^\[ediabas_busy\] Another ediabas_sweep call is still running on this Mac; nothing was sent for this one\. Wait for the other call's answer, then ask again once if the result is still needed\./);
    expect(jobPosts()).toHaveLength(posted);
    release();
    const r = await first;
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Swept 2 of 2 (0 left).");
    // Only the first call's reads: voltage, CAS, CDC_E65 after IDENT.
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toEqual(["NVE_65 IDENT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
    const third = await call("ediabas_sweep");
    expect(third.isError).toBeFalsy();
    expect(third.text).toContain("Swept 2 of 2 (0 left).");
  });

  it("counts the handler's time (the engine's health answer) against the budget", async () => {
    // The VM test spends the 20 s in the fa.trc read; the copied file's read has no hook, so the
    // sweep call's health answer (server.ts:1263, inside the budget from :1259) takes it here.
    let t = NOW;
    let slowHealth = false;
    car();
    agent.beforeAnswer((r) => {
      if (slowHealth && r.path === "/health") t += 20_000;
    });
    const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    slowHealth = true;
    const r = await call("ediabas_sweep", { budgetSeconds: 25 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Stopped: time budget");
    expect(jobPosts()).toHaveLength(1);
    // Not finished, so no module check: the fresh start's note still names the order's source.
    expect(r.text).toMatch(/^Vehicle order from the copied fa\.trc \([^\n]*\), written [^\n]* option codes \(1 mapped\)\. It is a copy/m);
  });

  it("refuses a changed list with invalid_arguments until restart: true", async () => {
    car();
    await mkdir(dataDir(), { recursive: true });
    // PE-R23: the stored sweep's order came from the same source (the copied fa.trc), so its list is compared.
    const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: "x", reason: "time budget", final: false }, orderSource: "file" };
    await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(stored));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] .*added: CDC_E65.*restart: true/);
    expect(jobPosts()).toHaveLength(1);
    const again = await call("ediabas_sweep", { restart: true });
    expect(again.text).toContain("Swept 2 of 2 (0 left).");
  });

  // PE-R23: a resumed sweep whose order now comes from another source keeps its own list and says so.
  it("a resumed sweep whose order now comes from another source keeps its own list and names both", async () => {
    car();
    await mkdir(dataDir(), { recursive: true });
    const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: "x", reason: "time budget", final: false }, orderSource: "file" };
    await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(stored));
    await writeFile(join(dataDir(), "vehicle-order.json"), JSON.stringify({ ...EARLIER_ORDER, order: { ...EARLIER_ORDER.order, options: ["672"] } }));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderEcu: "CAS" });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("the vehicle order's source changed since the sweep started (then: the copied fa.trc; now: the order read from the car); the sweep's own list is used");
    // Resumed: no order read, and only the stored list's module.
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN"]);
    expect(r.text).toContain("Swept 1 of 1 (0 left).");
  });

  describe("a fresh sweep reads the vehicle order from the car first (vehicleOrder.ecu)", () => {
    const orderModules: ExpectedModules = { always: ["CAS"], byOption: { "1AA": ["CDC_E65"] } };
    const posts = () => jobPosts().map((p) => `${p.ecu} ${p.job}`);
    const sweepList = async () => (JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { list: { ecu: string }[] }).list.map((m) => m.ecu);
    const storeEarlier = async () => {
      await mkdir(dataDir(), { recursive: true });
      await writeFile(join(dataDir(), "vehicle-order.json"), JSON.stringify(EARLIER_ORDER));
    };

    it("a fresh sweep reads the vehicle order first and expects its option modules", async () => {
      orderCar();
      const { call, logs } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job} ${p.timeoutSeconds}`)).toEqual([
        "CAS C_FA_LESEN 10",
        "FA FA_STREAM2STRUCT 10",
        "N62_TUE STATUS_IBS_MESSWERTE 10",
        "CAS FS_LESEN 10",
        "CDC_E65 FS_LESEN 10",
      ]);
      expect((jobPosts()[2] as { args?: string }).args).toBe(`1;${ORDER_STREAM}`);
      expect(await sweepList()).toEqual(["CAS", "CDC_E65"]);
      expect(JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")).orderSource).toBe("car");
      expect(r.text).toMatch(/^Vehicle order stored: E99, type ZZ11, 2 option codes\.\nVehicle order read from the car \(CAS C_FA_LESEN\) [^\n]*: E99, type ZZ11, 2 option codes \(1 mapped\)\./);
      expect(r.text).toContain("Swept 2 of 2 (0 left).");
      expect(r.text).toContain("Expected and answering (2): CAS (always), CDC_E65 ($1AA)");
      // The order read is a car read: kept in the session; the decoder is not.
      expect(await storedKeys(join(dataDir(), "sessions"))).toEqual(["CAS:C_FA_LESEN", "CAS:FS_LESEN", "CDC_E65:FS_LESEN", "N62_TUE:STATUS_IBS_MESSWERTE", "NVE_65:IDENT"]);
      // PE-R19: nothing the sweep prints or logs carries the stream.
      expect(r.text).not.toContain(ORDER_STREAM);
      expect(logs.join("\n")).not.toContain(ORDER_STREAM);
    });

    it("a resumed sweep does not read it again", async () => {
      let t = NOW;
      // Each job takes 6 s: the first call (budget 30) reads the order, the voltage and CAS, then stops
      // (CDC_E65, in CAS's request, comes back not_run: it would start after the request's start limit).
      orderCar({ onJob: () => void (t += 6000) });
      agent.useClock(() => t);
      const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const first = await call("ediabas_sweep", { budgetSeconds: 30 });
      expect(first.isError).toBeFalsy();
      expect(first.text).toContain("Stopped: time budget");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      const before = jobPosts().length;
      const second = await call("ediabas_sweep", { budgetSeconds: 30 });
      expect(second.isError).toBeFalsy();
      expect(posts().slice(before)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CDC_E65 FS_LESEN"]);
      expect(second.text).toContain("Swept 2 of 2 (0 left).");
      expect(second.text).not.toContain("Vehicle order stored");
      expect(posts().filter((p) => p === "CAS C_FA_LESEN")).toHaveLength(1);
    });

    it("a failed order read is a note, and the sweep goes on with the stored order", async () => {
      orderCar({ read: () => agentErr(502, "ediabas_error", "synthetic failure") });
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: \[ediabas_error\] [^\n]*\(CAS C_FA_LESEN\)\.\n/);
      expect(r.text).toContain("Vehicle order read from the car (CAS C_FA_LESEN) ");
      expect(r.text).toContain(": E98, 1 option codes (1 mapped).");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      expect(await sweepList()).toEqual(["CAS", "CDC_E65"]);
    });

    it("an order read that holds no order is a note; nothing is decoded and the earlier order is kept", async () => {
      orderCar({ read: () => ({ status: 200, body: jobResult("CAS", "C_FA_LESEN", [{ SPEICHER_STATUS: "UNBELEGT", JOB_STATUS: "OKAY" }]) }) });
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: CAS holds no vehicle order \(SPEICHER_STATUS UNBELEGT\)\. The earlier one is kept\.\n/);
      expect(posts()).not.toContain("FA FA_STREAM2STRUCT");
      expect(await sweepList()).toEqual(["CAS", "CDC_E65"]);
    });

    it("an order read the job policy refuses is a note; nothing is sent for it", async () => {
      orderCar();
      // E60 is a restricted ECU: C_FA_LESEN is not one of its jobs.
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "E60" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: \[job_not_allowed\] E60 C_FA_LESEN is not allowed by the job policy \(rule [^)]+\)\.\n/);
      expect(posts().slice(1)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN"]);
    });

    it("a would-latch order read sends nothing and is a note; the sweep goes on", async () => {
      orderCar({ describeFile: latchingFile("CAS:C_FA_LESEN") });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: \[job_would_latch\] not sent: CAS C_FA_LESEN sends \$31 30 [^\n]*[^.]\.\n/);
      expect(posts().slice(1)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN"]);
    });

    it.each([
      ["frame_refused", agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false })],
      ["cable_in_use", agentErr(409, "cable_in_use", "INPA holds the cable.")],
      ["ediabas_request_lost", agentErr(502, "ediabas_request_lost", "synthetic loss")],
    ])("a latch or final failure (%s) on the order read stops the sweep: an error, nothing more sent", async (code, reply) => {
      orderCar({ read: () => reply });
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBe(true);
      expect(r.text.startsWith(`[${code}] `)).toBe(true);
      expect(r.text).toContain("The sweep did not start: the vehicle order read (CAS C_FA_LESEN) failed");
      expect(r.text).not.toContain("Vehicle order not refreshed");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN"]);
      // PE-R28: the run is stopped for good, as after a final failure of the first voltage read.
      const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { stopped: { final: boolean; reason: string } };
      expect(state.stopped.final).toBe(true);
      expect(state.stopped.reason).toMatch(new RegExp(`^\\[${code}\\] .*\\(the vehicle order read, CAS C_FA_LESEN\\)$`));
    });

    // PE-R28: a final failure of the order read stops the run for good: a plain call sends nothing; restart: true reads again.
    it.each([
      ["job_timeout", "job_timeout", agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 })],
      // An engine answer the Mac cannot read as a result (the engine itself still runs): the Mac is not latched.
      ["ediabas_request_lost answered by a running engine (Mac not latched)", "ediabas_request_lost", agentErr(502, "ediabas_request_lost", "synthetic loss")],
    ])("after a final failure (%s) of the order read, a plain call sends nothing and is refused as final", async (_name, code, reply) => {
      let fail = true;
      orderCar({ read: () => (fail ? reply : null) });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const first = await call("ediabas_sweep");
      expect(first.isError).toBe(true);
      expect(first.text.startsWith(`[${code}] The sweep did not start: the vehicle order read (CAS C_FA_LESEN) failed`)).toBe(true);
      const before = agent.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs").length;
      const second = await call("ediabas_sweep");
      expect(second.isError).toBe(true);
      expect(second.text).toMatch(new RegExp(`^\\[invalid_arguments\\] The last sweep stopped for good at .*?: \\[${code}\\] .*\\(the vehicle order read, CAS C_FA_LESEN\\); call ediabas_sweep with restart: true once the cause is dealt with\\. Nothing was sent\\.`, "s"));
      expect(agent.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs")).toHaveLength(before);
      fail = false;
      const third = await call("ediabas_sweep", { restart: true });
      expect(third.isError).toBeFalsy();
      // The IDENT and the failed read, then the restarted run, which reads the order again.
      expect(posts().slice(2)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      expect(third.text).toContain("Swept 2 of 2 (0 left).");
    });

    // Minor 5: the real path of a lost order read: the engine child exits after reading it, so the Mac latches.
    it("an engine that exits on the order read: the call is ediabas_request_lost, the run final, and restart: true is refused by the latch", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      agent.failNext("exit");
      const first = await call("ediabas_sweep");
      expect(first.isError).toBe(true);
      expect(first.text.startsWith("[ediabas_request_lost] The sweep did not start: the vehicle order read (CAS C_FA_LESEN) failed")).toBe(true);
      const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { stopped: { final: boolean } };
      expect(state.stopped.final).toBe(true);
      const sent = () => agent.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs").length;
      const before = sent();
      const second = await call("ediabas_sweep");
      expect(second.text).toMatch(/^\[invalid_arguments\] The last sweep stopped for good/);
      const third = await call("ediabas_sweep", { restart: true });
      expect(third.isError).toBe(true);
      expect(third.text).toMatch(/^\[frame_refused\]/);
      expect(sent()).toBe(before);
    });

    // PE-R32 SAFETY: a final-class failure of the decoder (a job that sends nothing) ends the call as the read's does.
    it("an ediabas_request_lost from the decoder stops the sweep for good: an error, and a plain call sends nothing", async () => {
      let fail = true;
      orderCar({ decode: () => (fail ? agentErr(502, "ediabas_request_lost", "synthetic loss") : null) });
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const first = await call("ediabas_sweep");
      expect(first.isError).toBe(true);
      expect(first.text.startsWith("[ediabas_request_lost] The sweep did not start: the vehicle order decoder (FA FA_STREAM2STRUCT), run after the vehicle order read (CAS C_FA_LESEN), failed")).toBe(true);
      expect(first.text).not.toContain("Vehicle order not refreshed");
      expect(first.text).not.toContain(ORDER_STREAM);
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
      const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { stopped: { final: boolean; reason: string } };
      expect(state.stopped.final).toBe(true);
      expect(state.stopped.reason).toMatch(/^\[ediabas_request_lost\] .*\(the vehicle order decoder, FA FA_STREAM2STRUCT\)$/);
      // Nothing is stored: the earlier order is kept.
      expect(JSON.parse(await readFile(join(dataDir(), "vehicle-order.json"), "utf8"))).toEqual(EARLIER_ORDER);
      const before = posts().length;
      const second = await call("ediabas_sweep");
      expect(second.isError).toBe(true);
      expect(second.text).toMatch(/^\[invalid_arguments\] The last sweep stopped for good at .*?: \[ediabas_request_lost\] .*\(the vehicle order decoder, FA FA_STREAM2STRUCT\); call ediabas_sweep with restart: true once the cause is dealt with\. Nothing was sent\./s);
      expect(posts()).toHaveLength(before);
      fail = false;
      const third = await call("ediabas_sweep", { restart: true });
      expect(third.isError).toBeFalsy();
      expect(posts().slice(before)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
    });

    it("a decoder failure that is not final is still the note, and the sweep goes on", async () => {
      orderCar({ decode: () => agentErr(502, "ediabas_error", "synthetic decoder failure") });
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: the decoder FA FA_STREAM2STRUCT did not run \(\[ediabas_error\] [^\n]*\)\. The earlier one is kept\.\n/);
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      expect(r.text).toContain("Swept 2 of 2 (0 left).");
    });

    // PE-R29: the order read is held to the run's session limit and budget, as the module loop's jobs are.
    it("a car session at its limit: the order read is not sent, and the sweep stops as it does today", async () => {
      let t = NOW;
      orderCar();
      const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      // Reads 4 min apart keep the session open; at 9 min 55 s a 10 s job would take it past 10 min.
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      t += 4 * 60_000;
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      t += 4 * 60_000;
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      t += 115_000;
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(posts()).toEqual(["NVE_65 IDENT", "NVE_65 IDENT", "NVE_65 IDENT"]);
      expect(r.text).toMatch(/^Vehicle order not read from the car: car session at 10 min\.\n/);
      expect(r.text).toContain("Stopped: car session at 10 min");
      // PE-R30: the call ends before the run is made: no state, so the next call is a fresh run.
      await expect(readFile(join(dataDir(), "sweep.json"), "utf8")).rejects.toThrow();
    });

    it("a call whose budget is spent before the order read sends nothing", async () => {
      let t = NOW;
      let slowHealth = false;
      orderCar();
      agent.beforeAnswer((q) => {
        if (slowHealth && q.path === "/health") t += 20_000;
      });
      const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      slowHealth = true;
      const r = await call("ediabas_sweep", { budgetSeconds: 25 });
      expect(r.isError).toBeFalsy();
      expect(posts()).toEqual(["NVE_65 IDENT"]);
      expect(r.text).toMatch(/^Vehicle order not read from the car: time budget\.\nStopped: time budget — call ediabas_sweep again\./);
      // PE-R30: no state is saved, so the next call is still a fresh run, and it reads the order first.
      await expect(readFile(join(dataDir(), "sweep.json"), "utf8")).rejects.toThrow();
      slowHealth = false;
      const again = await call("ediabas_sweep", { budgetSeconds: 25 });
      expect(again.isError).toBeFalsy();
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      expect(again.text).toContain("Swept 2 of 2 (0 left).");
    });

    // Minor 1a/1b: a first-gate refusal after the order read went out says so, and keeps the order lines.
    it("a first voltage gate that refuses after the order read says only the order read was sent, and keeps its lines", async () => {
      orderCar({ describeFile: latchingFile("N62_TUE:STATUS_IBS_MESSWERTE") });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[job_would_latch\] The sweep did not start: the battery voltage read \(N62_TUE STATUS_IBS_MESSWERTE\) would latch the telegram gate: [^\n]*\. Only the vehicle order read \(CAS C_FA_LESEN\) was sent\./);
      expect(r.text).not.toContain("Nothing was sent.");
      expect(r.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
      // PE-R31: the next call in the same session uses the order read in it: no second C_FA_LESEN.
      const again = await call("ediabas_sweep");
      expect(again.isError).toBe(true);
      expect(again.text).toMatch(/^\[job_would_latch\] The sweep did not start: [^\n]*\. Nothing was sent\./);
      expect(again.text).toContain("Vehicle order already read from the car in this car session");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
    });

    // PE-R31: no repeat of the order read within one car session.
    it("an ediabas_job order read, then a fresh sweep in the same session: no second C_FA_LESEN", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      const read = await call("ediabas_job", { ecu: "CAS", job: "C_FA_LESEN" });
      expect(read.text).toContain("Vehicle order stored: E99, type ZZ11, 2 option codes.");
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(posts()).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN", "CDC_E65 FS_LESEN"]);
      expect(r.text).toMatch(/^Vehicle order already read from the car in this car session \(CAS C_FA_LESEN, [^)]*\): not read again\.\nVehicle order read from the car \(CAS C_FA_LESEN\) /);
      expect(await sweepList()).toEqual(["CAS", "CDC_E65"]);
    });

    it("an order stored before this car session is read again", async () => {
      orderCar();
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(posts().slice(1, 3)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
      expect(r.text).toMatch(/^Vehicle order stored: E99, type ZZ11, 2 option codes\./);
    });

    // Minor 6: a final stop that cannot be saved is logged (path only, no stream, no arguments).
    it("a final stop after the order read that cannot be saved is logged", async () => {
      orderCar({ read: () => agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 }) });
      // sweep.json is a folder: it cannot be read (no stored run) or written.
      await mkdir(join(dataDir(), "sweep.json"), { recursive: true });
      const { call, logs } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.text.startsWith("[job_timeout] The sweep did not start")).toBe(true);
      expect(logs).toContain(`warning: the sweep's final stop after the vehicle order read could not be saved to ${join(dataDir(), "sweep.json")}; the next call may send the order read again.`);
      expect(logs.join("\n")).not.toContain(ORDER_STREAM);
    });

    // Pins readOrderFirst's car.startedAt() guard: without it the loop's check() would skip the read
    // with "Vehicle order not read from the car: no car session …" and end the call (PE-R30), not
    // reach the module loop's refusal below. Both guards send nothing (defence in depth).
    it("no car session: no C_FA_LESEN sent (the car-session guard)", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[invalid_arguments\] The sweep starts only during a car session/);
      expect(r.text).not.toContain("Vehicle order");
      expect(jobPosts()).toHaveLength(0);
    });

    it("a configuration refusal comes before the order read: nothing is sent", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.text).toMatch(/^\[config_error\] battery\.sweepStopBelowVolts/);
      expect(posts()).toEqual(["NVE_65 IDENT"]);
    });

    it("a final stop is refused before the order read: nothing is sent", async () => {
      orderCar();
      await mkdir(dataDir(), { recursive: true });
      const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: new Date(NOW - 60_000).toISOString(), reason: "[job_timeout] timed out (CAS FS_LESEN)", final: true } };
      await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(stored));
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.text).toMatch(/^\[invalid_arguments\] The last sweep stopped for good at .*Nothing was sent\./s);
      expect(posts()).toEqual(["NVE_65 IDENT"]);
    });

    it("a latched bridge refuses before the order read: nothing is sent", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      await mkdir(join(dir, "state"), { recursive: true });
      await writeFile(join(dir, "state", "latch.json"), JSON.stringify({ at: "2026-12-02T09:59:00Z", ecu: "CAS", job: "X", what: "gate", reason: "frame_refused", concept: null, frame: "", frameLength: 0 }));
      const r = await call("ediabas_sweep");
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[frame_refused\]/);
      // Refused by the health check before the read, not by the read itself (which would also be frame_refused).
      expect(r.text).not.toContain("did not start: the vehicle order read");
      await expect(readFile(join(dataDir(), "sweep.json"), "utf8")).rejects.toThrow();
      expect(posts()).toEqual(["NVE_65 IDENT"]);
    });

    it("without vehicleOrder.ecu a sweep sends no C_FA_LESEN", async () => {
      orderCar();
      await storeEarlier();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_sweep");
      expect(r.isError).toBeFalsy();
      expect(posts().slice(1)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "CAS FS_LESEN"]);
      // PE-R24: the stored order is not used without the key either.
      expect(r.text).toMatch(/^No vehicle order \(vehicleOrder\.ecu is not set; vehicleOrder\.file is not set\)/);
    });
  });
});

describe("ediabas_sweep without fa.trc", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = jobBodies;
  const car = () =>
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        const sets = b.job === "STATUS_IBS_MESSWERTE" ? [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }] : [{ JOB_STATUS: "OKAY" }];
        return { status: 200, body: jobResult(b.ecu, b.job, sets) };
      },
    });
  const fsLesen = () => jobPosts().filter((p) => p.job === "FS_LESEN").map((p) => p.ecu);

  it("resumes a stored, non-final sweep on its own list, and says so", async () => {
    car();
    await mkdir(dataDir(), { recursive: true });
    const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }, { ecu: "CDC_E65", why: ["$672"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: "x", reason: "time budget", final: false } };
    await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(stored));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("the vehicle order could not be read; the sweep's own list is used");
    expect(fsLesen()).toEqual(["CAS", "CDC_E65"]);
    expect(r.text).toContain("Swept 2 of 2 (0 left).");
  });

  // vehicleOrder.ts:39 and :146: on native the reason is that there is no VM, and the fix is vehicleOrder.file.
  it("with no sweep to resume, sweeps the always-list only and says there is no vehicle order", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^No vehicle order \(vehicleOrder\.ecu is not set; vehicleOrder\.file is not set\): only "always" modules are expected\. Set vehicleOrder\.file in config\.local\.json to a copy of fa\.trc\./);
    expect(fsLesen()).toEqual(["CAS"]);
    expect(r.text).toContain("Swept 1 of 1 (0 left).");
  });

  it("an empty always-list (byOption only) is config_error; no job is sent", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: [], byOption: { "672": ["CDC_E65"] } } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[config_error\] expectedModules/);
    expect(jobPosts().map((p) => p.job)).toEqual(["IDENT"]);
    // The VM test also sees the fa.trc read (GET /logs/read); on native the order is read on this Mac, not from the engine.
  });
});

describe("ediabas_census", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const modules: ExpectedModules = { always: ["CAS", "HKL_65_2"], byOption: { "672": ["CDC_E65"] } };
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = jobBodies;
  /** A 12.4 V battery, IDENT answers with `bmwNr` for HKL_65_2; `onJob` runs on every job; `reply`, when it gives one, answers instead. The order, when a test wants one, is copiedFa(). */
  const car = (o: { bmwNr?: () => string; onJob?: () => void; reply?: (b: { ecu: string; job: string }) => ReturnType<typeof agentErr> | null } = {}) => {
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        o.onJob?.();
        const b = r.body as { ecu: string; job: string };
        const own = o.reply?.(b);
        if (own) return own;
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        if (b.job === "IDENT" && b.ecu === "HKL_65_2") return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: o.bmwNr?.() ?? "7188110", ID_HW_NR: "02", JOB_STATUS: "OKAY" }]) };
        if (b.job === "IDENT") return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: "6943832", JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
  };

  describe("a fresh census reads the vehicle order from the car first (vehicleOrder.ecu)", () => {
    const orderModules: ExpectedModules = { always: ["CAS"], byOption: { "1AA": ["CDC_E65"] } };
    const posts = () => jobPosts().map((p) => `${p.ecu} ${p.job}`);

    it("a fresh census reads the order first and asks its option modules", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_census");
      expect(r.isError).toBeFalsy();
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS IDENT", "CDC_E65 IDENT"]);
      expect(r.text).toMatch(/^Vehicle order stored: E99, type ZZ11, 2 option codes\.\nVehicle order read from the car \(CAS C_FA_LESEN\)/);
      expect(r.text).toContain("Census: 2 of 2 (0 left).");
      const state = JSON.parse(await readFile(join(dataDir(), "census.json"), "utf8")) as { orderSource: string };
      expect(state.orderSource).toBe("car");
      // Finished, so the next plain call is a fresh census; PE-R31: the order read in this session is used, not read again.
      const again = await call("ediabas_census");
      expect(again.text).toMatch(/^Vehicle order already read from the car in this car session \(CAS C_FA_LESEN, /);
      expect(posts().filter((p) => p === "CAS C_FA_LESEN")).toHaveLength(1);
    });

    it("no car session: no C_FA_LESEN sent", async () => {
      orderCar();
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      const r = await call("ediabas_census");
      expect(r.text).toMatch(/^\[invalid_arguments\] The census starts only during a car session/);
      expect(jobPosts()).toHaveLength(0);
    });

    it("a latch on the order read stops the census: an error, nothing more sent", async () => {
      orderCar({ read: () => agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false }) });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_census");
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^\[frame_refused\] /);
      expect(r.text).toContain("The census did not start: the vehicle order read (CAS C_FA_LESEN) failed");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN"]);
    });

    // PE-R30, the census twin.
    it("a census whose budget is spent before the order read saves nothing; the next call reads the order first", async () => {
      let t = NOW;
      let slowHealth = false;
      orderCar();
      agent.beforeAnswer((q) => {
        if (slowHealth && q.path === "/health") t += 20_000;
      });
      const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      slowHealth = true;
      const r = await call("ediabas_census", { budgetSeconds: 25 });
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not read from the car: time budget\.\nStopped: time budget — call ediabas_census again\./);
      expect(posts()).toEqual(["NVE_65 IDENT"]);
      await expect(readFile(join(dataDir(), "census.json"), "utf8")).rejects.toThrow();
      slowHealth = false;
      const again = await call("ediabas_census", { budgetSeconds: 25 });
      expect(again.isError).toBeFalsy();
      expect(posts().slice(1, 3)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
    });

    // PE-R28, the census twin.
    it("after a job_timeout on the order read, a plain call sends nothing and is refused as final; restart: true reads it again", async () => {
      let fail = true;
      orderCar({ read: () => (fail ? agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 }) : null) });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const first = await call("ediabas_census");
      expect(first.isError).toBe(true);
      expect(first.text.startsWith("[job_timeout] The census did not start: the vehicle order read (CAS C_FA_LESEN) failed")).toBe(true);
      const before = posts().length;
      const second = await call("ediabas_census");
      expect(second.text).toMatch(/^\[invalid_arguments\] The last census stopped for good at .*?: \[job_timeout\] .*\(the vehicle order read, CAS C_FA_LESEN\); call ediabas_census with restart: true once the cause is dealt with\. Nothing was sent\./s);
      expect(posts()).toHaveLength(before);
      fail = false;
      const third = await call("ediabas_census", { restart: true });
      expect(third.isError).toBeFalsy();
      expect(posts().slice(before)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT", "N62_TUE STATUS_IBS_MESSWERTE", "CAS IDENT", "CDC_E65 IDENT"]);
    });

    // PE-R32, the census twin.
    it("a frame_refused from the decoder stops the census: an error, the run final, nothing more sent", async () => {
      orderCar({ decode: () => agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: false }) });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_census");
      expect(r.isError).toBe(true);
      expect(r.text.startsWith("[frame_refused] The census did not start: the vehicle order decoder (FA FA_STREAM2STRUCT), run after the vehicle order read (CAS C_FA_LESEN), failed")).toBe(true);
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "FA FA_STREAM2STRUCT"]);
      const state = JSON.parse(await readFile(join(dataDir(), "census.json"), "utf8")) as { stopped: { final: boolean } };
      expect(state.stopped.final).toBe(true);
    });

    it("a failed order read is a note, and the census goes on", async () => {
      orderCar({ read: () => agentErr(502, "ediabas_error", "synthetic failure") });
      const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: orderModules, vehicleOrderEcu: "CAS" });
      await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
      const r = await call("ediabas_census");
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/^Vehicle order not refreshed: \[ediabas_error\] /);
      expect(r.text).toContain("No vehicle order (no vehicle order read from the car yet; vehicleOrder.file is not set)");
      expect(posts().slice(1)).toEqual(["CAS C_FA_LESEN", "N62_TUE STATUS_IBS_MESSWERTE", "CAS IDENT"]);
    });
  });

  it("sends nothing while the car sleeps (no car session)", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    const r = await call("ediabas_census");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] The census starts only during a car session/);
    expect(jobPosts()).toHaveLength(0);
  });

  it("a changed ID_BMW_NR in the next census is listed field by field; the label prints beside the ident", async () => {
    let nr = "7188110";
    let t = NOW;
    car({ bmwNr: () => nr, onJob: () => void (t += 1000) });
    const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules, moduleLabels: { HKL_65_2: "6135 6983205-01 (sticker)" } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_census");
    expect(first.text).toContain("Census finished: every module on the list is done.");
    expect(first.text).toContain("label 6135 6983205-01 (sticker) (config.local.json)");
    nr = "7188111";
    t += 60_000;
    const second = await call("ediabas_census");
    expect(second.isError).toBeFalsy();
    expect(second.text).toContain("HKL_65_2 ID_BMW_NR 7188110 → 7188111");
    expect(second.text).not.toContain("no earlier census stored");
    expect(await readdir(join(dataDir(), "census"))).toHaveLength(2);
  });

  it("after a final stop, a plain call is refused (nothing sent) until restart: true", async () => {
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        if (b.ecu === "CAS") return agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 });
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_census");
    expect(first.text).toMatch(/Stopped: .*job_timeout.*final: the census must be restarted \(restart: true\)/s);
    const before = jobPosts().length;
    const second = await call("ediabas_census");
    expect(second.text).toMatch(/^\[invalid_arguments\] The last census stopped for good at .*call ediabas_census with restart: true once the cause is dealt with\. Nothing was sent\./s);
    expect(jobPosts()).toHaveLength(before);
  });

  // Ported from the VM's tests with the order from copiedFa() (vehicleOrder.ts:158's line).
  it("a two-call census within the budget finishes and stores the record", async () => {
    let t = NOW;
    // Each job takes 6 s: a 20 s budget allows the voltage read and one module (the rest of its
    // request comes back not_run: they would start after the request's start limit).
    car({ onJob: () => void (t += 6000) });
    agent.useClock(() => t);
    const { call, auditLines } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_census", { budgetSeconds: 20 });
    expect(first.isError).toBeFalsy();
    expect(first.text).toContain("Stopped: time budget — call ediabas_census again.");
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job} ${p.timeoutSeconds}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE 10", "CAS IDENT 10", "HKL_65_2 IDENT 10", "CDC_E65 IDENT 10"]);
    // A fresh start names where the vehicle order came from; the resumed call does not repeat it.
    expect(first.text).toMatch(/^Vehicle order from the copied fa\.trc \([^\n]*\), written [^\n]* option codes \(1 mapped\)\. It is a copy/m);
    await expect(readdir(join(dataDir(), "census"))).rejects.toThrow();
    const second = await call("ediabas_census", { budgetSeconds: 30 });
    expect(second.isError).toBeFalsy();
    expect(jobPosts().slice(5).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "HKL_65_2 IDENT", "CDC_E65 IDENT"]);
    expect(second.text).toContain("Census: 3 of 3 (0 left).");
    expect(second.text).toContain("| HKL_65_2 | 7188110 | 02 |");
    expect(second.text).not.toContain("Vehicle order from the copied fa.trc");
    expect(second.text).toContain("no earlier census stored");
    expect(second.text).toMatch(/\n\nCar session: /);
    const files = await readdir(join(dataDir(), "census"));
    expect(files).toHaveLength(1);
    const rec = JSON.parse(await readFile(join(dataDir(), "census", files[0]!), "utf8")) as Record<string, { fields?: Record<string, string> }>;
    expect(Object.keys(rec).sort()).toEqual(["CAS", "CDC_E65", "HKL_65_2"]);
    expect(rec.HKL_65_2!.fields).toEqual({ ID_BMW_NR: "7188110", ID_HW_NR: "02" });
    expect(second.text).toContain(`Stored: ${join(dataDir(), "census", files[0]!)}`);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_census\tok\t\d+\tjob=\(census\)\tframes=\d+(\tframesSha=[0-9a-f]{12})?$/);
  });

  it("a module the car log has unpowered is still tried; when it does not answer, its line carries the (car log) label", async () => {
    car({ reply: (b) => (b.ecu === "CDC_E65" ? agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }) : null) });
    await mkdir(dataDir(), { recursive: true });
    await writeFile(join(dataDir(), "car-log.json"), JSON.stringify([{ id: "e1", at: "2026-12-01T10:00:00Z", day: false, kind: "fuse_out", item: "F40", modules: ["CDC_E65"], added: "2026-12-01T10:00:00Z" }]));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_census", { budgetSeconds: 30 });
    expect(r.isError).toBeFalsy();
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toContain("CDC_E65 IDENT");
    expect(r.text).toMatch(new RegExp(`^CDC_E65: [^\\n]*, expected: F40 out since ${escapeRe(localTime(new Date("2026-12-01T10:00:00Z")).slice(0, 16))} \\(car log\\)$`, "m"));
    expect(r.text).not.toContain("skipped");
  });

  it("refuses a second call while one is still running (nothing sent), and runs again once it has finished", async () => {
    car();
    const { reached, release } = holdJob((b) => b.ecu === "CAS" && b.job === "IDENT");
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = call("ediabas_census");
    await reached;
    const posted = jobPosts().length;
    const second = await call("ediabas_census", { restart: true });
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/^\[ediabas_busy\] Another ediabas_census call is still running on this Mac; nothing was sent for this one\. Wait for the other call's answer, then ask again once if the result is still needed\./);
    const sweep = await call("ediabas_sweep");
    expect(sweep.text).toMatch(/^\[ediabas_busy\] Another ediabas_census call is still running on this Mac; nothing was sent for this one\. Wait for the other call's answer, then ask again once if the result is still needed\./);
    expect(jobPosts()).toHaveLength(posted);
    release();
    const r = await first;
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Census: 3 of 3 (0 left).");
    const third = await call("ediabas_census");
    expect(third.isError).toBeFalsy();
  });

  it("an engine without startWithinSeconds: the census stops for good, naming ediabas_census, nothing marked", async () => {
    agent.setResponders({
      "POST /ediabas/job": (q) => {
        const b = q.body as { ecu: string; job: string };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      },
      "POST /ediabas/jobs": () => oldEngine(),
    });
    const { call, auditLines } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_census");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(`Stopped: [bad_request] ${OLD_ENGINE_TEXT} (CAS, HKL_65_2, CDC_E65 IDENT) — final: the engine may be older than this server: update both together, then call ediabas_census with restart: true.`);
    expect(r.text).not.toContain("Census finished");
    const state = JSON.parse(await readFile(join(dataDir(), "census.json"), "utf8")) as { done: Record<string, unknown>; stopped: { final: boolean } };
    expect(state.done).toEqual({});
    expect(state.stopped.final).toBe(true);
    await expect(readdir(join(dataDir(), "census"))).rejects.toThrow();
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_census\tbad_request\t/);
  });

  it("refuses a census call while a sweep is running, naming the sweep; nothing sent", async () => {
    car();
    // The sweep's CAS FS_LESEN waits in the engine until released: the sweep call is still running.
    const { reached, release } = holdJob((b) => b.ecu === "CAS" && b.job === "FS_LESEN");
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, vehicleOrderFile: await copiedFa() });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const sweep = call("ediabas_sweep");
    await reached;
    const posted = jobPosts().length;
    const census = await call("ediabas_census");
    expect(census.isError).toBe(true);
    expect(census.text).toMatch(/^\[ediabas_busy\] Another ediabas_sweep call is still running on this Mac; nothing was sent for this one\. Wait for the other call's answer, then ask again once if the result is still needed\./);
    expect(jobPosts()).toHaveLength(posted);
    expect(jobPosts().some((p) => p.job === "IDENT" && p.ecu !== "NVE_65")).toBe(false);
    release();
    expect((await sweep).text).toContain("Swept 3 of 3 (0 left).");
    expect((await call("ediabas_census")).text).toContain("Census: 3 of 3 (0 left).");
  });
});

describe("ediabas_fault_history", () => {
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });

  it("needs an ecu or a code", async () => {
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_fault_history");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\]/);
  });

  it("reads the stored sessions only; nothing is sent", async () => {
    const sessions = join(dir, "data", "sessions");
    await mkdir(sessions, { recursive: true });
    const sets = [{ F_ORT_NR: 0x9317, F_ORT_TEXT: "Synthetic 9317" }];
    await writeFile(join(sessions, "2026-12-01T09-00-00Z.json"), JSON.stringify({ reads: { "N62_TUE:FS_LESEN": { ecu: "N62_TUE", job: "FS_LESEN", args: "", at: "2026-12-01T09:00:05Z", variant: null, sets } } }));
    const { call, auditLines } = await connect({ env: withDir() });
    const r = await call("ediabas_fault_history", { ecu: "N62_TUE", code: "9317" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("9317");
    expect(r.text).not.toContain("Car session:");
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_fault_history\tok\t/);
  });
});

describe("ediabas_trend", () => {
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const SESSION = readFileSync(new URL("./data/session-2026-12-02.json", import.meta.url), "utf8");
  const store = async () => {
    const sessions = join(dir, "data", "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "2026-12-02T20-57-28Z.json"), SESSION);
  };

  it("reads the stored sessions and the seed only; nothing is sent to the agent", async () => {
    await store();
    await writeFile(join(dir, "data", "trend-seed.json"), JSON.stringify([{ date: "2026-11-30", soc: 78, source: "owner's notes" }]));
    const { call, auditLines } = await connect({ env: withDir(), trendCodes: [{ ecu: "KGM_60", code: "9448", info: true, label: "MPM AUS" }] });
    const r = await call("ediabas_trend");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("| hand: owner's notes |");
    expect(r.text).toContain("| bridge 2026-12-02T20:57:28Z |");
    expect(r.text).toContain("| present, frequency 5 |");
    expect(r.text).not.toContain("Car session:");
    expect(agent.requests).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_trend\tok\t/);
  });

  it("save: true writes bridge-trend-*.md to the captures folder without overwriting", async () => {
    await store();
    const NOW = new Date(2026, 11, 3, 9, 5).getTime();
    const { call } = await connect({ env: withDir(), now: () => NOW });
    const a = await call("ediabas_trend", { save: true });
    const b = await call("ediabas_trend", { save: true });
    const captures = join(dir, "data", "captures");
    expect((await readdir(captures)).sort()).toEqual(["bridge-trend-2026-12-03-0905-2.md", "bridge-trend-2026-12-03-0905.md"]);
    expect(a.text.startsWith(`Saved to ${join(captures, "bridge-trend-2026-12-03-0905.md")}.`)).toBe(true);
    expect(b.text.startsWith(`Saved to ${join(captures, "bridge-trend-2026-12-03-0905-2.md")}.`)).toBe(true);
    expect(agent.requests).toHaveLength(0);
  });

  it("last is 1 to 30", async () => {
    const { call } = await connect({ env: withDir() });
    expect((await call("ediabas_trend", { last: 0 })).isError).toBe(true);
    expect((await call("ediabas_trend", { last: 31 })).isError).toBe(true);
  });
});

describe("car_log", () => {
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const SESSION = readFileSync(new URL("./data/session-2026-12-02.json", import.meta.url), "utf8");
  const NOW = Date.parse("2026-12-21T00:40:11Z");

  it("add, list and remove: the event, a bridge cable session and what is out now; audited ok, nothing sent", async () => {
    const sessions = join(dir, "data", "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "2026-12-02T20-57-28Z.json"), SESSION);
    const { call, auditLines } = await connect({ env: withDir(), now: () => NOW });

    const add = await call("car_log_add", { kind: "fuse_out", at: "2026-12-01T10:00:00Z", item: "f51", modules: ["dwa_e65"], note: "drain test" });
    expect(add.isError).toBeFalsy();
    expect(add.text).toMatch(/^Recorded: 2026-12-01 \d\d:00  fuse out F51 \(DWA_E65\); drain test  \[e1\]$/m);
    expect(add.text).toMatch(/^Out now: F51 since 2026-12-01 \d\d:00 \(DWA_E65\)\.$/m);
    expect(JSON.parse(await readFile(join(dir, "data", "car-log.json"), "utf8"))).toHaveLength(1);

    const list = await call("car_log_list");
    expect(list.isError).toBeFalsy();
    const lines = list.text.split("\n");
    const ev = lines.findIndex((l) => l.includes("[e1]"));
    const span = lines.findIndex((l) => /  bridge: cable session$/.test(l));
    expect(ev).toBeGreaterThan(0);
    expect(span).toBeGreaterThan(ev);
    expect(lines[span]).toBe(`${localTime(new Date("2026-12-02T20:57:34Z")).slice(0, 16)}–${localTime(new Date("2026-12-02T21:01:17Z")).slice(11, 16)}  bridge: cable session`);
    expect(lines.at(-1)).toMatch(/^Out now: F51 since/);

    const removed = await call("car_log_remove", { id: "e1" });
    expect(removed.isError).toBeFalsy();
    expect(removed.text).toMatch(/^Removed: .*\[e1\]$/m);
    expect(removed.text).toContain("No fuse is logged as out.");
    const after = await call("car_log_list");
    expect(after.text).not.toContain("[e1]");
    expect(after.text).toMatch(/^The car log is empty/);

    const audit = (await auditLines()).slice(-4);
    expect(audit.map((l) => l.split("\t").slice(1, 3))).toEqual([
      ["car_log_add", "ok"],
      ["car_log_list", "ok"],
      ["car_log_remove", "ok"],
      ["car_log_list", "ok"],
    ]);
    expect(agent.requests).toHaveLength(0);
  });

  it("a date-only fuse_out for today, added at 09:00, is out at once", async () => {
    const nine = new Date(2026, 11, 21, 9, 0).getTime();
    const { call } = await connect({ env: withDir(), now: () => nine });
    const add = await call("car_log_add", { kind: "fuse_out", at: "2026-12-21", item: "F51", modules: ["DWA_E65"] });
    expect(add.isError).toBeFalsy();
    expect(add.text).toContain("Recorded: 2026-12-21 (time not given)  fuse out F51 (DWA_E65)  [e1]");
    expect(add.text).toContain("Out now: F51 since 2026-12-21 (time not given) (DWA_E65).");
    expect(JSON.parse(await readFile(join(dir, "data", "car-log.json"), "utf8"))[0]).toMatchObject({ at: "2026-12-21", day: true });
  });

  it("refusals are invalid_arguments, and an unusable file is left as it was", async () => {
    await mkdir(join(dir, "data"), { recursive: true });
    const { call, logs } = await connect({ env: withDir(), now: () => NOW });
    expect((await call("car_log_add", { kind: "fuse_out" })).text).toMatch(/^\[invalid_arguments\].*item/);
    expect((await call("car_log_add", { kind: "locked", at: "2026-12-21T00:47:00Z" })).text).toMatch(/^\[invalid_arguments\].*ahead/);
    expect((await call("car_log_remove", { id: "e9" })).text).toMatch(/^\[invalid_arguments\].*e9/);
    expect((await call("car_log_list", { last: 201 })).isError).toBe(true);

    const file = join(dir, "data", "car-log.json");
    await writeFile(file, "{ not json");
    const add = await call("car_log_add", { kind: "locked" });
    expect(add.text).toMatch(/^\[config_error\].*car-log\.json/);
    expect(await readFile(file, "utf8")).toBe("{ not json");
    const list = await call("car_log_list");
    expect(list.isError).toBeFalsy();
    expect(list.text).toMatch(/^The car log file is not usable: .*car-log\.json is not valid JSON/);
    expect(list.text).toContain("No fuse is logged as out.");
    expect(logs.some((l) => /car-log\.json is not valid JSON/.test(l))).toBe(true);
    expect(agent.requests).toHaveLength(0);
  });
});

describe("ediabas_module_check", () => {
  // Without vehicleOrderFile there is no vehicle order on native, so only "always" modules are
  // expected; the tests that need the order give it copiedFa().
  const dataDir = () => join(dir, "data");
  const modules: ExpectedModules = { always: ["CAS"], byOption: { "672": ["CDC_E65"] } };
  /** A stored session (start like 2026-12-01T09:00:00Z) in which `ecu` answered FS_LESEN. */
  const session = async (start: string, ecu: string) => {
    await mkdir(join(dataDir(), "sessions"), { recursive: true });
    const read = { ecu, job: "FS_LESEN", args: "", at: start, variant: ecu, sets: [{ JOB_STATUS: "OKAY" }] };
    await writeFile(join(dataDir(), "sessions", `${start.replace(/:/g, "-")}.json`), JSON.stringify({ reads: { [`${ecu}:FS_LESEN`]: read } }));
  };
  const sweep = async (sessions: string[], stopped: { reason: string; final: boolean }) => {
    await mkdir(dataDir(), { recursive: true });
    const state = { startedAt: sessions[0] ?? "2026-12-02T09:00:00Z", list: [{ ecu: "CAS", why: ["always"] }, { ecu: "CDC_E65", why: ["$672"] }], sessions, done: { CAS: { at: "x", outcome: "read", variant: "CAS" } }, previousSilent: [], stopped: { at: "x", ...stopped } };
    await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(state));
  };
  const local = (iso: string) => localTime(new Date(iso));

  it("uses a sweep that is not finished, with its sessions on the Checked line", async () => {
    await session("2026-11-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z"], { reason: "time budget", final: false });
    await session("2026-12-01T09:00:00Z", "CDC_E65");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check");
    expect(r.text.split("\n")[0]).toBe(`Checked: sweep started ${local("2026-11-01T09:00:00Z")} (sessions ${local("2026-11-01T09:00:00Z")})`);
    expect(r.text).toContain("Expected and answering (1): CAS (always)");
  });

  it("treats a blank session as not given", async () => {
    await session("2026-12-01T09:00:00Z", "CAS");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check", { session: "   " });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-12-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CAS (always)");
  });

  // Ported from the VM's tests with the order from copiedFa(), where the VM read fa.trc through GET /logs/read.
  it("ignores a finished sweep when a newer car session is stored, and says what it checked", async () => {
    await session("2026-11-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z"], { reason: "done", final: true });
    await session("2026-12-01T09:00:00Z", "CDC_E65");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules, vehicleOrderFile: await copiedFa() });
    const r = await call("ediabas_module_check");
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-12-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CDC_E65 ($672)");
    expect(r.text).toContain("Expected, not read in this session (1): CAS (always)");
  });

  it("uses a finished sweep whose newest session is the newest stored", async () => {
    await session("2026-11-01T09:00:00Z", "CDC_E65");
    await session("2026-12-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z", "2026-12-01T09:00:00Z"], { reason: "done", final: true });
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules, vehicleOrderFile: await copiedFa() });
    const r = await call("ediabas_module_check");
    expect(r.text.split("\n")[0]).toBe(`Checked: sweep started ${local("2026-11-01T09:00:00Z")} (sessions ${local("2026-11-01T09:00:00Z")}, ${local("2026-12-01T09:00:00Z")})`);
    expect(r.text).toContain("Expected and answering (2): CAS (always), CDC_E65 ($672)");
  });

  it("with session, checks that session and not the sweep", async () => {
    await session("2026-11-01T09:00:00Z", "CDC_E65");
    await sweep(["2026-12-01T09:00:00Z"], { reason: "time budget", final: false });
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules, vehicleOrderFile: await copiedFa() });
    const r = await call("ediabas_module_check", { session: " 2026-11-01T09:00:00Z " });
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-11-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CDC_E65 ($672)");
  });

  it("reads the copied fa.trc on this Mac and asks the engine nothing", async () => {
    const { call, auditLines } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } }, vehicleOrderFile: await copiedFa() });
    const r = await call("ediabas_module_check");
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe("Checked: no stored car session");
    expect(r.text).toContain(`Vehicle order from the copied fa.trc (${join(dir, "fa.trc")}), written`);
    expect(r.text).toContain("Expected, not read in this session (2): CAS (always), CDC_E65 ($672)");
    expect(agent.requests).toEqual([]);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_module_check\tok\t/);
  });
});

describe("pre-flight telegram check", () => {
  /** A job that sends $31 30 00 10 (StartRoutineByLocalIdentifier): the telegram gate refuses it. */
  const LATCHING = sendingCode([0x84, 0x12, 0xf1, 0x31, 0x30, 0x00, 0x10]);
  const READING = sendingCode([0x83, 0x12, 0xf1, 0x22, 0xf1, 0x90]);
  /** describe-file answers: the code of the jobs in `latching` ("ECU:JOB") sends $31, every other job reads. */
  const fileJobs =
    (latching: string[]): Responder =>
    (r) => {
      const ecu = (r.query.get("ecu") ?? "").toUpperCase();
      const job = (r.query.get("job") ?? "").toUpperCase();
      return {
        status: 200,
        body: {
          ecu,
          variant: ecu,
          file: `${ecu}.prg`,
          source: "file",
          job,
          comment: "Synthetic",
          descriptionHash: null,
          verdict: { allowed: true, rule: "allow.global", review: "not_required" },
          arguments: [],
          results: [],
          code: latching.includes(`${ecu}:${job}`) ? LATCHING : READING,
          durationMs: 4,
        },
      };
    };
  const car = (latching: string[], o: Record<string, Responder> = {}) => agent.setResponders({ "GET /ediabas/describe-file": fileJobs(latching), ...o });
  const sends = () => agent.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs");
  const preflightReads = () => agent.requests.filter((q) => q.path.startsWith("/ediabas/describe-file?"));

  it("jobs: clear jobs run unchanged, each read once from its file", async () => {
    car([]);
    const { call } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "NVE_65", job: "STATUS_X" }] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^2 of 2 ran\./);
    expect(r.text).not.toContain("WARNING");
    const again = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
    expect(again.isError).toBeFalsy();
    const query = (q: { path: string }) => new URL(q.path, "http://stub").searchParams;
    expect(preflightReads().map((q) => query(q).get("job"))).toEqual(["IDENT", "STATUS_X"]);
    expect(preflightReads().every((q) => query(q).get("code") === "true")).toBe(true);
  });

  it("job: enforce refuses a would-latch job; nothing is sent", async () => {
    car(["NVE_65:STATUS_X"]);
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_would_latch\] not sent: NVE_65 STATUS_X sends \$31 30/);
    expect(sends()).toHaveLength(0);
  });

  it("job: a policy refusal comes first; the pre-flight reads nothing", async () => {
    car(["NVE_65:STEUERN_X"]);
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STEUERN_X" });
    expect(r.text).toMatch(/^\[job_not_allowed\]/);
    expect(preflightReads()).toHaveLength(0);
  });

  it("job: warn mode runs and prefixes WARNING", async () => {
    car(["NVE_65:STATUS_X"]);
    const { call } = await connect({ preflight: "warn" });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^WARNING: pre-flight: sends \$31 30 \(StartRoutineByLocalIdentifier\); the telegram gate refuses it\n\nNVE_65 STATUS_X: job status OKAY/);
    expect(sends()).toHaveLength(1);
  });

  it("job: preflightExceptions runs with the exception line", async () => {
    car(["NVE_65:STATUS_X"]);
    const { call } = await connect({ preflightExceptions: [{ job: "NVE_65:STATUS_X", reason: "ran OKAY at the car on 2026-11-30" }] });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(
      /^WARNING: pre-flight would block this \(sends \$31 30 \(StartRoutineByLocalIdentifier\); the telegram gate refuses it\); allowed by preflightExceptions: ran OKAY at the car on 2026-11-30\n\nNVE_65 STATUS_X: job status OKAY/,
    );
    expect(sends()).toHaveLength(1);
  });

  it("job: a pre-flight that cannot read the file does not block the job", async () => {
    car([], { "GET /ediabas/describe-file": () => agentErr(500, "internal_error", "boom") });
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^NVE_65 IDENT: job status OKAY/);
    expect(sends()).toHaveLength(1);
  });

  it("watch checks once before the first run", async () => {
    let t = 0;
    car([], { "POST /ediabas/job": (q) => ((t += 1_000), { status: 200, body: jobResult("NVE_65", (q.body as { job: string }).job, [{ STAT_TASTE: 0 }]) }) });
    const { call } = await connect({ now: () => t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 3 });
    expect(r.isError).toBeFalsy();
    expect(preflightReads()).toHaveLength(1);
    const order = agent.requests.map((q) => q.path.split("?")[0]).filter((p) => p !== "/health" && p !== "/hello");
    expect(order).toEqual(["/ediabas/describe-file", "/ediabas/job", "/ediabas/job", "/ediabas/job"]);
  });

  it("watch: a would-latch job is refused before the first run", async () => {
    car(["NVE_65:STATUS_TASTE"]);
    const { call } = await connect();
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 3 });
    expect(r.text).toMatch(/^\[job_would_latch\]/);
    expect(sends()).toHaveLength(0);
  });

  it("read_faults: a would-latch FS_LESEN_DETAIL with details refuses before the faults are read", async () => {
    car(["D_MOTOR:FS_LESEN_DETAIL"]);
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65", "D_MOTOR"], details: true });
    expect(r.text).toMatch(/^\[job_would_latch\] not sent: D_MOTOR FS_LESEN_DETAIL sends \$31/);
    expect(sends()).toHaveLength(0);
  });

  it("saves verdicts in <dataDir>/preflight-cache.json under the agent's version and telegrams hash", async () => {
    car([]);
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const cache = JSON.parse(await readFile(join(dir, "data", "preflight-cache.json"), "utf8")) as { stamp: string; entries: Record<string, { verdict: string }> };
    expect(cache.entries["NVE_65:IDENT"]!.verdict).toBe("clear");
    expect(cache.stamp).toContain("0.1.0");
  });

  // preflight.ts:355: the engine's frame gate latches until the owner runs ediabasd unlatch, not until a restart.
  it("jobs: one would-latch item refuses the batch, in the engine's words", async () => {
    car(["NVE_65:STATUS_X", "KGM_60:STATUS_Y"]);
    const { call, auditLines } = await connect();
    const r = await call("ediabas_jobs", {
      jobs: [
        { ecu: "NVE_65", job: "IDENT" },
        { ecu: "NVE_65", job: "STATUS_X" },
        { ecu: "KGM_60", job: "STATUS_Y" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_would_latch\] not sent: /);
    expect(r.text).toContain("NVE_65 STATUS_X sends $31 30 (StartRoutineByLocalIdentifier); the telegram gate refuses it");
    expect(r.text).toContain("KGM_60 STATUS_Y sends $31 30");
    expect(r.text).toContain("The engine's frame gate would refuse this request and latch until the owner clears it (ediabasd unlatch).");
    expect(sends()).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_jobs\tjob_would_latch\t/);
  });

  // On native the voltage source goes in a request of its own (server.ts:947), so two requests are sent.
  it("vehicle_status: warn mode prints the warning first and reads, the source in its own request", async () => {
    car(["NVE_65:STATUS_BORDNETZSPANNUNG"]);
    const { call } = await connect({ voltageSources: NVE_VOLTAGE, preflight: "warn" });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^WARNING: pre-flight: NVE_65 STATUS_BORDNETZSPANNUNG sends \$31 30/);
    expect(r.text).toContain("Voltage (NVE_65 STATUS_BORDNETZSPANNUNG): job status OKAY");
    expect(sends()).toHaveLength(2);
    expect(JSON.parse(sends()[1]!.body).items).toEqual([{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }]);
  });
});

describe("value meanings through the tools", () => {
  const describeFile: Responder = (r) => {
    const d = defaultResponders()["GET /ediabas/describe-file"]!(r);
    if (!("body" in d) || !r.query.get("job")) return d;
    return { ...d, body: { ...(d.body as object), results: [{ name: "STAT_MODE", type: "int", comment: "Beschreibung: Modus Gültige Werte: 0=aus,1=an Einheit: keine" }] } };
  };
  const run = (sets: Record<string, unknown>[]): Responder => (r) => {
    const b = r.body as { ecu: string; job: string };
    return { status: 200, body: jobResult(b.ecu, b.job, sets) };
  };

  const both = (describe: Responder, job: Responder) => agent.setResponders({ "GET /ediabas/describe-file": describe, "POST /ediabas/job": job });

  it("ediabas_job prints the SGBD's meaning beside the value", async () => {
    both(describeFile, run([{ STAT_MODE: 1, JOB_STATUS: "OKAY" }]));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("STAT_MODE=1 (= an; SGBD)");
    const raw = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE", raw: true });
    expect(raw.text).not.toContain("SGBD)");
  });

  it("ediabas_session_report asks the engine nothing: a table not read yet gives no meaning, one already read does", async () => {
    const named: Responder = (r) => {
      const table = r.query.get("table");
      if (table) return { status: 200, body: { ecu: "NVE_65", file: "NVE_65.prg", source: "file", table, columns: ["WERT", "TEXT"], rowCount: 1, matched: 1, rows: [["1", "an"]], truncated: false } };
      const d = describeFile(r);
      if (!("body" in d) || !r.query.get("job")) return d;
      return { ...d, body: { ...(d.body as object), results: [{ name: "STAT_MODE", type: "int", comment: "Beschreibung: Modus Gültige Werte: table TAB_MODE" }] } };
    };
    both(named, run([{ STAT_MODE: 1, JOB_STATUS: "OKAY" }]));
    const { call } = await connect();
    const LEFT_OUT = "\n## Readings\n\nValue meanings may be missing for NVE_65 STATUS_TASTE: ";
    // Raw: the pre-flight reads and keeps the description; no table is read.
    await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE", raw: true });
    let before = agent.requests.length;
    const cold = await call("ediabas_session_report");
    expect(agent.requests.slice(before)).toEqual([]);
    expect(cold.text).toContain("STAT_MODE=1");
    expect(cold.text).not.toContain("SGBD)");
    expect(cold.text).toContain(LEFT_OUT);
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE" })).text).toContain("STAT_MODE=1 (= an; SGBD)");
    before = agent.requests.length;
    const warm = await call("ediabas_session_report");
    expect(warm.text).toContain("STAT_MODE=1 (= an; SGBD)");
    expect(warm.text).not.toContain("Value meanings may be missing");
    expect(agent.requests.slice(before)).toEqual([]);
  });

  it("a failing describe leaves ediabas_job output unchanged", async () => {
    both(() => agentErr(500, "internal", "boom"), run([{ STAT_MODE: 1, JOB_STATUS: "OKAY" }]));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("STAT_MODE=1\n");
    expect(r.text).not.toContain("SGBD)");
  });

  it("ediabas_watch prints the meaning in the first read", async () => {
    const clock = { t: 0 };
    both(describeFile, (q) => {
      clock.t += 1_000;
      return run([{ STAT_MODE: 0, JOB_STATUS: "OKAY" }])(q);
    });
    const { call } = await connect({ now: () => clock.t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 2 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("STAT_MODE=0 (= aus; SGBD)");
  });

  it("a failing describe leaves ediabas_watch output unchanged", async () => {
    const clock = { t: 0 };
    both(() => agentErr(500, "internal", "boom"), (q) => {
      clock.t += 1_000;
      return run([{ STAT_MODE: 0, JOB_STATUS: "OKAY" }])(q);
    });
    const { call } = await connect({ now: () => clock.t });
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "STATUS_TASTE", intervalSeconds: 1, durationSeconds: 2 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("STAT_MODE=0\n");
    expect(r.text).not.toContain("SGBD)");
  });
});


describe("one call per car tool at a time, and the client's cancel (B20)", () => {
  const jobPosts = jobBodies;

  it.each(["ediabas_job", "ediabas_watch"])("a second %s while one runs answers ediabas_busy and sends nothing; once it has finished the tool runs again", async (tool) => {
    const { reached, release } = holdJob((b) => b.ecu === "NVE_65" && b.job === "IDENT");
    const { call, auditLines } = await connect();
    const args = tool === "ediabas_watch" ? { ecu: "NVE_65", job: "IDENT", durationSeconds: 1 } : { ecu: "NVE_65", job: "IDENT" };
    const first = call(tool, args);
    await reached;
    const before = agent.requests.length;
    const second = await call(tool, args);
    expect(second.isError).toBe(true);
    expect(second.text.split("\n\n")[0]).toBe(
      `[ediabas_busy] Another ${tool} call is still running on this Mac; nothing was sent for this one. Wait for the other call's answer, then ask again once if the result is still needed.`,
    );
    // Not even a health request.
    expect(agent.requests).toHaveLength(before);
    expect((await auditLines()).at(-1)).toMatch(new RegExp(`\\t${tool}\\tediabas_busy\\t`));
    release();
    expect((await first).isError).toBeFalsy();
    expect((await call(tool, args)).isError).toBeFalsy();
  });

  it("another car tool is not held up by the guard", async () => {
    const { reached, release } = holdJob((b) => b.ecu === "NVE_65" && b.job === "IDENT");
    const { call } = await connect();
    const first = call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    await reached;
    const other = call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] });
    release();
    expect((await first).isError).toBeFalsy();
    expect((await other).isError).toBeFalsy();
  });

  /** Holds the call's first request that sends no job (its health or a pre-flight file read), so the client can cancel before any job. */
  function holdBeforeJobs(): { reached: Promise<string>; release: () => void } {
    let entered!: (path: string) => void;
    const reached = new Promise<string>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let done = false;
    agent.beforeAnswer((r) => {
      if (done || r.path === "/ediabas/job" || r.path === "/ediabas/jobs") return;
      done = true;
      entered(r.path);
      return held;
    });
    return { reached, release };
  }

  it.each([
    ["ediabas_read_faults", { ecus: ["NVE_65", "CAS"], details: true }],
    ["ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 3 }],
  ] as const)("%s cancelled before its first request sends no job", async (tool, args) => {
    const { client, auditLines } = await connect();
    const sent = () => toolRequests().filter((r) => r.path === "/ediabas/job" || r.path === "/ediabas/jobs");
    const { reached, release } = holdBeforeJobs();
    const ac = new AbortController();
    const answer = client.callTool({ name: tool, arguments: args }, undefined, { signal: ac.signal }).catch((e: unknown) => e);
    await reached;
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect(await answer).toBeInstanceOf(Error);
    const last = async () => (await auditLines().catch(() => [] as string[])).at(-1) ?? "";
    for (let i = 0; i < 200 && !(await last()).includes(`\t${tool}\t`); i++) await new Promise((r) => setTimeout(r, 10));
    expect((await auditLines()).at(-1)).toContain(`\t${tool}\t`);
    expect(sent()).toEqual([]);
    // The SDK drops a cancelled call's answer, so its text is pinned in faults.test.ts and watch.test.ts.
  });

  it.each([
    ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
    ["ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }] }],
    ["ediabas_vehicle_status", {}],
  ] as const)("%s cancelled before its first request sends no job, and is audited cancelled (fix round 2)", async (tool, args) => {
    const { client, auditLines } = await connect({ voltageSources: NVE_VOLTAGE });
    const sent = () => toolRequests().filter((r) => r.path === "/ediabas/job" || r.path === "/ediabas/jobs");
    const { reached, release } = holdBeforeJobs();
    const ac = new AbortController();
    const answer = client.callTool({ name: tool, arguments: args }, undefined, { signal: ac.signal }).catch((e: unknown) => e);
    await reached;
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect(await answer).toBeInstanceOf(Error);
    const last = async () => (await auditLines().catch(() => [] as string[])).at(-1) ?? "";
    for (let i = 0; i < 200 && !(await last()).includes(`\t${tool}\t`); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await last()).toMatch(new RegExp(`\\t${tool}\\tcancelled\\t`));
    expect(sent()).toEqual([]);
  });

  it("ediabas_vehicle_status cancelled while its first request runs sends no second request, and is audited cancelled (fix round 2)", async () => {
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let done = false;
    agent.beforeAnswer((r) => {
      if (done || r.path !== "/ediabas/jobs") return;
      done = true;
      entered();
      return held;
    });
    const { client, auditLines } = await connect({ voltageSources: NVE_VOLTAGE });
    const ac = new AbortController();
    const answer = client.callTool({ name: "ediabas_vehicle_status", arguments: {} }, undefined, { signal: ac.signal }).catch((e: unknown) => e);
    await reached;
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect(await answer).toBeInstanceOf(Error);
    const last = async () => (await auditLines().catch(() => [] as string[])).at(-1) ?? "";
    for (let i = 0; i < 200 && !(await last()).includes("\tediabas_vehicle_status\t"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await last()).toMatch(/\tediabas_vehicle_status\tcancelled\t/);
    expect(toolRequests().filter((r) => r.path === "/ediabas/jobs")).toHaveLength(1);
  });

  /**
   * Fix round 3: the client's cancel lands while a car request of the run waits in the engine
   * queue, after the loop's own check passed: the describe-file read of `ecu job` (the pre-flight,
   * the last step before the job) is held while another call's health is queued, then released;
   * the run's job waits behind that health, which is held while the client cancels.
   */
  async function cancelWhileQueued(call: (tool: string, args?: Record<string, unknown>) => Promise<unknown>, start: (signal: AbortSignal) => Promise<unknown>, ecu: string, job: string): Promise<void> {
    let phase = 0;
    let enteredA!: () => void;
    const reachedA = new Promise<void>((res) => (enteredA = res));
    let releaseA!: () => void;
    const heldA = new Promise<void>((res) => (releaseA = res));
    let enteredB!: () => void;
    const reachedB = new Promise<void>((res) => (enteredB = res));
    let releaseB!: () => void;
    const heldB = new Promise<void>((res) => (releaseB = res));
    agent.beforeAnswer((r) => {
      if (phase === 0 && r.path === "/ediabas/describe-file") {
        if (r.query.get("ecu") !== ecu || r.query.get("job") !== job) return;
        phase = 1;
        enteredA();
        return heldA;
      }
      if (phase === 1 && r.path === "/health") {
        phase = 2;
        enteredB();
        return heldB;
      }
    });
    const ac = new AbortController();
    const run = start(ac.signal);
    await reachedA;
    const other = call("ediabas_list_ecus");
    await new Promise((r) => setTimeout(r, 50));
    releaseA();
    await reachedB;
    // The run's job is now queued behind the other call's health.
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    releaseB();
    expect(await run).toBeInstanceOf(Error);
    await other;
  }

  it.each([
    ["ediabas_sweep", "sweep", "FS_LESEN", "Swept 2 of 2 (0 left)."],
    ["ediabas_census", "census", "IDENT", "Census: 2 of 2 (0 left)."],
  ] as const)("%s: a cancel while a module's request waits in the queue leaves that module to do, and the next call reads it (fix round 3)", async (tool, noun, job, finished) => {
    const NOW = Date.parse("2026-12-02T10:00:00Z");
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: "1234567", JOB_STATUS: "OKAY" }]) };
      },
    });
    const dataDir = join(dir, "data");
    const { client, call, auditLines } = await connect({ now: () => NOW, battery: { sweepStopBelowVolts: 11.8 }, env: { EDIABAS_DATA_DIR: dataDir }, expectedModules: { always: ["CAS", "CDC_E65"], byOption: {} } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    await cancelWhileQueued(call, (signal) => client.callTool({ name: tool, arguments: {} }, undefined, { signal }).catch((e: unknown) => e), "CAS", job);
    for (let i = 0; i < 200 && !(await auditLines()).at(-1)!.includes(`\t${tool}\t`); i++) await new Promise((r) => setTimeout(r, 10));
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toEqual(["NVE_65 IDENT", "N62_TUE STATUS_IBS_MESSWERTE"]);
    const state = JSON.parse(await readFile(join(dataDir, `${noun}.json`), "utf8")) as { done: Record<string, unknown>; stopped: { reason: string; final: boolean } };
    expect(Object.keys(state.done)).toEqual([]);
    expect(state.stopped).toMatchObject({ reason: "the client cancelled this call", final: false });
    const next = await call(tool);
    expect(next.text).toContain(finished);
    expect(jobPosts().slice(2).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", `CAS ${job}`, `CDC_E65 ${job}`]);
  });

  it("ediabas_sweep: a cancel while the vehicle order read waits in the queue sends and saves nothing, so the next call reads the order first (fix round 3)", async () => {
    const NOW = Date.parse("2026-12-02T10:00:00Z");
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
    const dataDir = join(dir, "data");
    const { client, call, auditLines } = await connect({ now: () => NOW, battery: { sweepStopBelowVolts: 11.8 }, env: { EDIABAS_DATA_DIR: dataDir }, expectedModules: { always: ["CAS"], byOption: {} }, vehicleOrderEcu: "CAS" });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    await cancelWhileQueued(call, (signal) => client.callTool({ name: "ediabas_sweep", arguments: {} }, undefined, { signal }).catch((e: unknown) => e), "CAS", "C_FA_LESEN");
    for (let i = 0; i < 200 && !(await auditLines()).at(-1)!.includes("\tediabas_sweep\t"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toEqual(["NVE_65 IDENT"]);
    await call("ediabas_sweep");
    expect(jobPosts()[1]).toMatchObject({ ecu: "CAS", job: "C_FA_LESEN" });
  });

  it("a sweep the client cancels stops before its next request: the job in flight finishes and is kept, nothing more is sent", async () => {
    const NOW = Date.parse("2026-12-02T10:00:00Z");
    agent.setResponders({
      "POST /ediabas/job": (r) => {
        const b = r.body as { ecu: string; job: string };
        if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
        return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
      },
    });
    const { reached, release } = holdJob((b) => b.ecu === "CAS" && b.job === "FS_LESEN");
    const dataDir = join(dir, "data");
    // Seven modules: the first six go as one jobs request (held), so the cancel is seen before the next.
    const always = ["CAS", "CDC_E65", "M3", "M4", "M5", "M6", "M7"];
    const { client, call, auditLines } = await connect({ now: () => NOW, battery: { sweepStopBelowVolts: 11.8 }, env: { EDIABAS_DATA_DIR: dataDir }, expectedModules: { always, byOption: {} } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const ac = new AbortController();
    const cancelled = client.callTool({ name: "ediabas_sweep", arguments: {} }, undefined, { signal: ac.signal }).catch((e: unknown) => e);
    await reached;
    ac.abort();
    // The cancel notification reaches the server before the held job is answered.
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect(await cancelled).toBeInstanceOf(Error);
    for (let i = 0; i < 200 && !(await auditLines()).at(-1)!.includes("\tediabas_sweep\t"); i++) await new Promise((r) => setTimeout(r, 10));
    const six = always.slice(0, 6);
    expect(jobPosts().map((p) => `${p.ecu} ${p.job}`)).toEqual(["NVE_65 IDENT", "N62_TUE STATUS_IBS_MESSWERTE", ...six.map((m) => `${m} FS_LESEN`), "N62_TUE STATUS_IBS_MESSWERTE"]);
    const state = JSON.parse(await readFile(join(dataDir, "sweep.json"), "utf8")) as { done: Record<string, unknown>; stopped: { reason: string; final: boolean } };
    expect(Object.keys(state.done)).toEqual(six);
    expect(state.stopped).toMatchObject({ reason: "the client cancelled this call", final: false });
    // The next call resumes where it stopped.
    const next = await call("ediabas_sweep");
    expect(next.text).toContain("Swept 7 of 7 (0 left).");
    expect(jobPosts().slice(9).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "M7 FS_LESEN"]);
  });
});

describe("the audit outcome of a call that ended in a final-class error part-way (B15)", () => {
  it("a read-faults whose second request is refused by the frame gate is audited frame_refused; its text is unchanged", async () => {
    const ok = jobsResponder();
    let n = 0;
    override("POST /ediabas/jobs", (q) => (++n === 2 ? agentErr(409, "frame_refused", "synthetic refusal", { what: "send", reason: "service", latched: true }) : ok(q)));
    const { call, auditLines } = await connect();
    const ecus = Array.from({ length: 12 }, (_, i) => `M${String(i).padStart(2, "0")}`);
    const r = await call("ediabas_read_faults", { ecus, includeInfoMemory: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("[frame_refused]");
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_read_faults\tframe_refused\t\d+\tecu=M00,M01/);
  });

  it("a read-faults whose items all read stays ok", async () => {
    override("POST /ediabas/jobs", jobsResponder());
    const { call, auditLines } = await connect();
    await call("ediabas_read_faults", { ecus: ["NVE_65"] });
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_read_faults\tok\t/);
  });

  /** The stub's jobs answer with the items `fail` picks answered by the error `code` instead (fix round 1). */
  const jobsFailing = (fail: (it: { ecu: string; job: string }) => boolean, code: string, details: unknown) => {
    const ok = jobsResponder();
    return (q: Parameters<Responder>[0]) => {
      const r = ok(q) as { status: number; body: { items: unknown[] } };
      const asked = (q.body as { items: { ecu: string; job: string }[] }).items;
      return { ...r, body: { ...r.body, items: r.body.items.map((it, i) => (fail(asked[i]!) ? { ok: false, result: null, error: { code, message: "synthetic", details } } : it)) } };
    };
  };

  it("an ediabas_jobs whose second item ended in a final-class error is audited with that code; another error stays ok (fix round 1)", async () => {
    override("POST /ediabas/jobs", jobsFailing((it) => it.ecu === "CAS", "job_timeout", { timeoutSeconds: 10 }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("[job_timeout]");
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_jobs\tjob_timeout\t/);
    override("POST /ediabas/jobs", jobsFailing((it) => it.ecu === "CAS", "ediabas_error", { errorCode: 98, errorText: "SYS-0098: bad argument" }));
    await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "CAS", job: "IDENT" }] });
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_jobs\tok\t/);
  });

  it("an ediabas_vehicle_status whose voltage source ended in a final-class error is audited with that code (fix round 1)", async () => {
    override("POST /ediabas/jobs", jobsFailing((it) => it.ecu === "NVE_65", "job_timeout", { timeoutSeconds: 10 }));
    const { call, auditLines } = await connect({ voltageSources: NVE_VOLTAGE });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Ignition (UTILITY STATUS_ZUENDUNG): job status OKAY");
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_vehicle_status\tjob_timeout\t/);
  });

  it("a census that stopped on a final-class error is audited with that code (fix round 1)", async () => {
    const NOW = Date.parse("2026-12-02T10:00:00Z");
    override("POST /ediabas/job", (q) => {
      const b = q.body as { ecu: string; job: string };
      if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      if (b.ecu === "CAS" && b.job === "IDENT") return agentErr(409, "cable_in_use", "INPA holds the cable.");
      return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: "1234567", JOB_STATUS: "OKAY" }]) };
    });
    const { call, auditLines } = await connect({ now: () => NOW, battery: { sweepStopBelowVolts: 11.8 }, env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules: { always: ["CAS", "CDC_E65"], byOption: {} } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_census");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("cable_in_use");
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_census\tcable_in_use\t/);
  });

  it("a watch stopped by a final-class error after its first read is audited with that code", async () => {
    let n = 0;
    override("POST /ediabas/job", (q) => (++n === 2 ? agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 }) : { status: 200, body: jobResult(ecuOfBody(q), "IDENT", [{ JOB_STATUS: "OKAY" }]) }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_watch", { ecu: "NVE_65", job: "IDENT", intervalSeconds: 1, durationSeconds: 3 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("[job_timeout]");
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_watch\tjob_timeout\t/);
  });

  it("a sweep that stopped on a final-class error is audited with that code", async () => {
    const NOW = Date.parse("2026-12-02T10:00:00Z");
    override("POST /ediabas/job", (q) => {
      const b = q.body as { ecu: string; job: string };
      if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
      if (b.ecu === "CAS" && b.job === "FS_LESEN") return agentErr(409, "cable_in_use", "INPA holds the cable.");
      return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
    });
    const { call, auditLines } = await connect({ now: () => NOW, battery: { sweepStopBelowVolts: 11.8 }, env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules: { always: ["CAS", "CDC_E65"], byOption: {} } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/Stopped: .*cable_in_use.*restart: true/);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_sweep\tcable_in_use\t\d+\tjob=\(sweep\)/);
  });
});

const ecuOfBody = (q: { body: unknown }) => String((q.body as { ecu?: unknown }).ecu ?? "");

describe("the audit line counts and hashes the frames the engine reported sent (B17)", () => {
  const TWO = { live: true, complete: true, frames: [{ concept: 0x010f, hex: "82 12 F1 1A 80", status: "sent" }, { concept: 0x010f, hex: "82 12 F1 1A 81", status: "sent" }] };
  /** The first 12 hex of SHA-256 over the frames in order, each its 2-byte big-endian length, then its bytes. */
  const shaOf = (hex: string[]) => {
    const h = createHash("sha256");
    for (const f of hex) {
      const b = Buffer.from(f.split(" ").map((x) => parseInt(x, 16)));
      h.update(Uint8Array.from([b.length >> 8, b.length & 0xff])).update(b);
    }
    return h.digest("hex").slice(0, 12);
  };

  it("one ediabas_job whose record lists two frames writes frames=2 and their hash; no frame bytes", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("NVE_65", "IDENT", [{ JOB_STATUS: "OKAY" }]), sent: TWO }));
    const { call, auditLines } = await connect();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const line = (await auditLines()).at(-1)!;
    expect(line).toMatch(new RegExp(`\\tediabas_job\\tok\\t\\d+\\tecu=NVE_65\\tjob=IDENT\\tframes=2\\tframesSha=${shaOf(["82 12 F1 1A 80", "82 12 F1 1A 81"])}$`));
    expect(line).not.toMatch(/82 12|8212/i);
  });

  it("a request that wrote no frame writes frames=0 and no hash; a tool that sends no job writes neither", async () => {
    const { call, auditLines } = await connect();
    await call("ediabas_job", { ecu: "UTILITY", job: "STATUS_ZUENDUNG" });
    expect((await auditLines()).at(-1)).toMatch(/\tjob=STATUS_ZUENDUNG\tframes=0$/);
    await call("ediabas_list_ecus");
    expect((await auditLines()).at(-1)).not.toContain("frames=");
  });

  it("a refused frame is counted too: the call fails and its record is in the line", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("NVE_65", "IDENT", [{ JOB_STATUS: "OKAY" }]), sent: { live: true, complete: true, frames: [{ concept: 0x010f, hex: "82 12 F1 14 FF FF", status: "sent" }] } }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[telegram_not_allowed\]/);
    expect((await auditLines()).at(-1)).toMatch(new RegExp(`\\tediabas_job\\ttelegram_not_allowed\\t\\d+\\tecu=NVE_65\\tjob=IDENT\\tframes=1\\tframesSha=${shaOf(["82 12 F1 14 FF FF"])}$`));
  });

  it("failed and cancelled frames are not counted as sent: framesFailed= counts them, the hash is of the sent ones", async () => {
    const sent = { live: true, complete: true, frames: [{ concept: 0x010f, hex: "82 12 F1 1A 80", status: "sent" }, { concept: 0x010f, hex: "82 12 F1 1A 81", status: "failed" }, { concept: 0x010f, hex: "82 12 F1 1A 82", status: "cancelled" }] };
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("NVE_65", "IDENT", [{ JOB_STATUS: "OKAY" }]), sent }));
    const { call, auditLines } = await connect();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect((await auditLines()).at(-1)).toMatch(new RegExp(`\\tjob=IDENT\\tframes=1\\tframesSha=${shaOf(["82 12 F1 1A 80"])}\\tframesFailed=2$`));
  });

  it("a record this Mac cannot read writes frames=?", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("NVE_65", "IDENT", [{ JOB_STATUS: "OKAY" }]), sent: { live: true, complete: true, frames: "x" } }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect((await auditLines()).at(-1)).toMatch(/\tjob=IDENT\tframes=\?$/);
  });
});

describe("ediabas_drain_read", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-21T09:00:00Z");
  type Item = { ecu: string; job: string; args?: string };
  const jobsSent = () => toolRequests().filter((r) => r.path === "/ediabas/jobs").map((r) => JSON.parse(r.body).items as Item[]);
  const STEP_1 = "Step 1 done: KGM_60 history blocks 1 and 3; N62_TUE STATUS_SYSTEMCHECK_PM_INFO_1, STATUS_SYSTEMCHECK_PM_INFO_2 and STATUS_IBS_MESSWERTE (5 of 5 read).";
  const STEP_2 = "Step 2 done: fault memory of N62_TUE, with details.";
  const STEP_3 = "Step 3 done: fault and info memory of KGM_60, with details.";

  /**
   * The car on the stub engine, with a clock that moves 12 s (a step's worst case) on each step's
   * first request once `tick` is set: the details requests take no time.
   */
  async function drainCar(o: { policy?: PolicyGuard; fail?: { item: (it: Item) => boolean; code: string } } = {}) {
    const clock = { t: NOW, tick: false };
    const base = jobsResponder({ faults: { N62_TUE: [0x2ded], KGM_60: [] } });
    override("POST /ediabas/jobs", (r) => {
      const items = (r.body as { items: Item[] }).items;
      if (clock.tick && !items.some((it) => it.job.endsWith("_DETAIL"))) clock.t += 12_000;
      const answer = base(r) as { status: number; body: { items: unknown[] } };
      const fail = o.fail;
      if (!fail) return answer;
      const failed = answer.body.items.map((it, i) => (fail.item(items[i]!) ? { ok: false, result: null, error: { code: fail.code, message: "synthetic", details: {} } } : it));
      return { ...answer, body: { ...answer.body, items: failed } };
    });
    const c = await connect({ env: withDir(), now: () => clock.t, ...(o.policy ? { policy: o.policy } : {}) });
    return { ...c, clock };
  }
  /** Opens a car session at NOW (as ediabas_vehicle_status would) and starts the clock. */
  const openSession = async (c: Awaited<ReturnType<typeof drainCar>>) => {
    expect((await c.call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
    c.clock.tick = true;
  };
  /** An earlier read, 8 days before, for the comparison. */
  const earlierRead = async () => {
    await mkdir(join(dataDir(), "sessions"), { recursive: true });
    const at = "2026-12-13T19:09:51Z";
    const r = (ecu: string, job: string, sets: Record<string, unknown>[]) => ({ ecu, job, args: "", at, variant: ecu, sets });
    await writeFile(
      join(dataDir(), "sessions", "2026-12-13T19-09-51Z.json"),
      JSON.stringify({ reads: { "N62_TUE:FS_LESEN": r("N62_TUE", "FS_LESEN", [{ F_ORT_NR: 0x2ef4, F_ORT_TEXT: "Fault 12020" }]), "KGM_60:FS_LESEN": r("KGM_60", "FS_LESEN", [{ JOB_STATUS: "OKAY" }]) } }),
    );
  };

  it("refuses with no car session, as the sweep does; nothing is sent", async () => {
    const c = await drainCar();
    const r = await c.call("ediabas_drain_read");
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "[invalid_arguments] The drain read starts only during a car session (a read from the car in the last 5 min). Switch the ignition on and run ediabas_vehicle_status first, then call ediabas_drain_read. Nothing was sent.",
    );
    expect(toolRequests()).toHaveLength(0);
    expect((await c.auditLines()).at(-1)).toMatch(/\tediabas_drain_read\tinvalid_arguments\t\d+\tjob=\(drain read\)$/);
  });

  it("steps 1 and 2 in the first call, step 3 and the comparison in the second; a third sends nothing", async () => {
    await earlierRead();
    const c = await drainCar();
    await openSession(c);

    const first = await c.call("ediabas_drain_read");
    expect(first.isError).toBeFalsy();
    expect(jobsSent()).toEqual([
      [
        { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1" },
        { ecu: "KGM_60", job: "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3" },
        { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1" },
        { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_2" },
        { ecu: "N62_TUE", job: "STATUS_IBS_MESSWERTE" },
      ],
      [{ ecu: "N62_TUE", job: "FS_LESEN" }],
      [{ ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "11757" }],
    ]);
    expect(first.text).toMatch(new RegExp(`^${[STEP_1, STEP_2, "Steps left: 3. Call ediabas_drain_read again."].map(escapeRe).join("\\n")}\\n\\nCar session: 24 s since the first read from the car`));

    const second = await c.call("ediabas_drain_read");
    expect(second.isError).toBeFalsy();
    expect(jobsSent().slice(3)).toEqual([
      [
        { ecu: "KGM_60", job: "FS_LESEN" },
        { ecu: "KGM_60", job: "IS_LESEN" },
      ],
    ]);
    const start = localTime(new Date(NOW)).slice(0, 16);
    const parts = second.text.split("\n\n");
    expect(parts[0]).toBe(`Drain read complete (car session of ${start}).\n${STEP_3}`);
    expect(parts[1]).toMatch(/^Comparing the car session of 2026-12-21 \d\d:00:00 with 2026-12-13 \d\d:09:51\./);
    expect(second.text).toMatch(/ {2}N62_TUE FS_LESEN \([^)]*\):\n {4}new: 0x2DED Fault 11757\n {4}gone: 0x2EF4 Fault 12020/);
    expect(second.text).toMatch(/\n\nFull views: ediabas_session_report\.\n\nCar session: /);
    // The same comparison ediabas_changes prints.
    const changes = await c.call("ediabas_changes");
    expect(second.text).toContain(changes.text);

    const before = agent.requests.length;
    const third = await c.call("ediabas_drain_read");
    expect(third.isError).toBeFalsy();
    expect(agent.requests).toHaveLength(before);
    expect(third.text).toMatch(new RegExp(`^Drain read complete \\(car session of ${escapeRe(start)}\\)\\.\\n\\n${escapeRe(changes.text)}\\n\\nFull views: ediabas_session_report\\.\\n\\nCar session: `));
    expect((await c.auditLines()).at(-1)).toMatch(/\tediabas_drain_read\tok\t\d+\tjob=\(drain read\)$/);
  });

  it("with no earlier read to compare, the complete read prints ediabas_changes' own text for it", async () => {
    const c = await drainCar();
    await openSession(c);
    await c.call("ediabas_drain_read", { budgetSeconds: 30 });
    const r = await c.call("ediabas_drain_read", { budgetSeconds: 30 });
    expect(r.isError).toBeFalsy();
    const changes = await c.call("ediabas_changes");
    expect(changes.text).toMatch(/^Only one car session is stored/);
    expect(r.text).toContain(`.\n\n${changes.text}\n\nFull views: ediabas_session_report.`);
  });

  it("extra modules are read in step 2; N62_TUE and KGM_60 among them are not read twice", async () => {
    const c = await drainCar();
    await openSession(c);
    const r = await c.call("ediabas_drain_read", { ecus: ["IHKA60", "kgm_60", "n62_tue"], budgetSeconds: 30 });
    expect(r.text).toContain("Step 2 done: fault memory of N62_TUE and IHKA60, with details.");
    expect(jobsSent()[1]).toEqual([
      { ecu: "N62_TUE", job: "FS_LESEN" },
      { ecu: "IHKA60", job: "FS_LESEN" },
    ]);
    // A sixth extra is refused before anything is sent.
    const before = agent.requests.length;
    const six = await c.call("ediabas_drain_read", { ecus: ["A", "B", "C", "D", "E", "F"] });
    expect(six.isError).toBe(true);
    expect(agent.requests).toHaveLength(before);
  });

  it("a refused job in step 2 ends the call with the refusal; step 2 is left for the next call", async () => {
    const real = PolicyGuard.load();
    const policy = Object.create(real) as PolicyGuard;
    let refuse = true;
    policy.evaluate = (item) => (refuse && item.job === "FS_LESEN_DETAIL" ? { allowed: false, rule: "test" } : real.evaluate(item)) as ReturnType<PolicyGuard["evaluate"]>;
    const c = await drainCar({ policy });
    await openSession(c);
    const r = await c.call("ediabas_drain_read");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\] /);
    // Step 1 went out; nothing of step 2.
    expect(jobsSent()).toHaveLength(1);
    refuse = false;
    c.clock.t += 1_000;
    const again = await c.call("ediabas_drain_read", { budgetSeconds: 10 });
    expect(again.text).toMatch(new RegExp(`^${escapeRe(STEP_2)}\\nSteps left: 3\\. Call ediabas_drain_read again\\.`));
    expect(jobsSent()[1]).toEqual([{ ecu: "N62_TUE", job: "FS_LESEN" }]);
  });

  it("a module that never answers in step 2: step 2 runs once in the car session; the end says what is missing, every time", async () => {
    const c = await drainCar({ fail: { item: (it) => it.ecu === "IHKA60", code: "ediabas_error" } });
    await openSession(c);
    const NOT_STORED = "Not stored in step 2: IHKA60:FS_LESEN ([ediabas_error]); it is not run again in this car session.";
    const r = await c.call("ediabas_drain_read", { ecus: ["IHKA60"], budgetSeconds: 30 });
    expect(r.isError).toBeFalsy();
    expect(r.text.startsWith(`${STEP_1}\nStep 2 done: fault memory of N62_TUE and IHKA60, with details.\n${NOT_STORED}\nSteps left: 3. Call ediabas_drain_read again.\n\nCar session: `)).toBe(true);
    expect(jobsSent()).toHaveLength(3);

    // The second call does not send step 2 again: step 3 only.
    const second = await c.call("ediabas_drain_read", { ecus: ["IHKA60"] });
    expect(jobsSent().slice(3)).toEqual([
      [
        { ecu: "KGM_60", job: "FS_LESEN" },
        { ecu: "KGM_60", job: "IS_LESEN" },
      ],
    ]);
    const start = localTime(new Date(NOW)).slice(0, 16);
    expect(second.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${STEP_3}\n${NOT_STORED}`);
    expect(second.text).toContain("\n\nFull views: ediabas_session_report.");

    // A third sends nothing and still says what is missing.
    const before = agent.requests.length;
    const third = await c.call("ediabas_drain_read", { ecus: ["IHKA60"] });
    expect(agent.requests).toHaveLength(before);
    expect(third.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${NOT_STORED}`);
  });

  it("with ecus given, a step 3 read that never answers: step 3 is sent once in the car session and the read ends done, with reads missing", async () => {
    const c = await drainCar({ fail: { item: (it) => it.ecu === "KGM_60" && it.job === "IS_LESEN", code: "ediabas_error" } });
    await openSession(c);
    const NOT_STORED = "Not stored in step 3: KGM_60:IS_LESEN ([ediabas_error]); it is not run again in this car session.";
    await c.call("ediabas_drain_read", { ecus: ["IHKA60"], budgetSeconds: 30 });
    const step3Sent = () => jobsSent().filter((b) => b.some((it) => it.ecu === "KGM_60" && it.job === "IS_LESEN")).length;
    const second = await c.call("ediabas_drain_read", { ecus: ["IHKA60"] });
    expect(second.isError).toBeFalsy();
    expect(step3Sent()).toBe(1);
    const start = localTime(new Date(NOW)).slice(0, 16);
    expect(second.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${STEP_3}\n${NOT_STORED}`);
    // A third call sends nothing and ends the same way.
    const before = agent.requests.length;
    const third = await c.call("ediabas_drain_read", { ecus: ["IHKA60"] });
    expect(agent.requests).toHaveLength(before);
    expect(third.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${NOT_STORED}`);
  });

  it("with ecus given, a step 1 job that fails (not final-class): step 1 is sent once in the car session and the read ends done, with reads missing", async () => {
    const c = await drainCar({ fail: { item: (it) => it.job === "STATUS_IBS_MESSWERTE", code: "ediabas_error" } });
    await openSession(c);
    const NOT_STORED = "Not stored in step 1: N62_TUE:STATUS_IBS_MESSWERTE ([ediabas_error]); it is not run again in this car session.";
    const step1Sent = () => jobsSent().filter((b) => b.some((it) => it.job === "STATUS_IBS_MESSWERTE")).length;
    const first = await c.call("ediabas_drain_read", { ecus: ["IHKA60"], budgetSeconds: 30 });
    expect(first.isError).toBeFalsy();
    expect(first.text).toContain("Steps left: 3. Call ediabas_drain_read again.");
    const second = await c.call("ediabas_drain_read", { ecus: ["IHKA60"], budgetSeconds: 30 });
    expect(second.isError).toBeFalsy();
    expect(step1Sent()).toBe(1);
    const start = localTime(new Date(NOW)).slice(0, 16);
    expect(second.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${STEP_3}\n${NOT_STORED}`);
    const before = agent.requests.length;
    const third = await c.call("ediabas_drain_read", { ecus: ["IHKA60"] });
    expect(agent.requests).toHaveLength(before);
    expect(third.text.split("\n\n")[0]).toBe(`Drain read done, with reads missing (car session of ${start}).\n${NOT_STORED}`);
  });

  it("a final-class error in a step: no further step is started, and the call does not ask to be called again", async () => {
    const c = await drainCar({ fail: { item: (it) => it.job === "STATUS_IBS_MESSWERTE", code: "job_timeout" } });
    await openSession(c);
    const r = await c.call("ediabas_drain_read", { budgetSeconds: 30 });
    expect(r.isError).toBeFalsy();
    expect(jobsSent()).toHaveLength(1);
    expect(r.text).toMatch(
      /^Step 1 done: [^\n]*\(4 of 5 read\)\.\nNot stored in step 1: N62_TUE:STATUS_IBS_MESSWERTE \(\[job_timeout\]\)\.\nStopped: step 1 ended with \[job_timeout\]\. Do not call ediabas_drain_read again until the cause is dealt with \(run bridge_health on its own and follow what it says\)\.\n\nCar session: /,
    );
    expect((await c.auditLines()).at(-1)).toMatch(/\tediabas_drain_read\tjob_timeout\t/);
    // Not remembered as run: the next call in the car session runs step 1 again.
    c.clock.t += 1_000;
    await c.call("ediabas_drain_read", { budgetSeconds: 10 });
    expect(jobsSent()).toHaveLength(2);
    expect(jobsSent()[1]).toEqual(jobsSent()[0]);
  });

  it("a call the client cancels between step 2's list and its details: step 2 is not remembered, and the next call runs it again", async () => {
    const c = await drainCar();
    await openSession(c);
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let done = false;
    agent.beforeAnswer((r) => {
      if (done || r.path !== "/ediabas/jobs") return;
      const items = (r.body as { items: Item[] }).items;
      if (!items.some((it) => it.ecu === "N62_TUE" && it.job === "FS_LESEN")) return;
      done = true;
      entered();
      return held;
    });
    const ac = new AbortController();
    const cancelled = c.client.callTool({ name: "ediabas_drain_read", arguments: { budgetSeconds: 30 } }, undefined, { signal: ac.signal }).catch((e: unknown) => e);
    await reached;
    ac.abort();
    // The cancel notification reaches the server before the held list request is answered.
    await new Promise((r) => setTimeout(r, 50));
    release();
    expect(await cancelled).toBeInstanceOf(Error);
    for (let i = 0; i < 200 && !(await c.auditLines()).at(-1)!.includes("\tediabas_drain_read\t"); i++) await new Promise((r) => setTimeout(r, 10));
    // Step 1 and step 2's list went out; its detail request did not.
    expect(jobsSent().map((b) => b.map((it) => it.job))).toEqual([
      ["STATUS_HISTORIENSPEICHER_LESEN_BLOCK_1", "STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3", "STATUS_SYSTEMCHECK_PM_INFO_1", "STATUS_SYSTEMCHECK_PM_INFO_2", "STATUS_IBS_MESSWERTE"],
      ["FS_LESEN"],
    ]);
    c.clock.t += 1_000;
    const next = await c.call("ediabas_drain_read", { budgetSeconds: 10 });
    expect(next.text).toMatch(new RegExp(`^${escapeRe(STEP_2)}\\nSteps left: 3\\.`));
    expect(jobsSent().slice(2)).toEqual([[{ ecu: "N62_TUE", job: "FS_LESEN" }], [{ ecu: "N62_TUE", job: "FS_LESEN_DETAIL", args: "11757" }]]);
  });

  it("a second call while one runs is ediabas_busy and sends nothing", async () => {
    const c = await drainCar();
    await openSession(c);
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let done = false;
    agent.beforeAnswer((r) => {
      if (done || r.path !== "/ediabas/jobs") return;
      done = true;
      entered();
      return held;
    });
    const first = c.call("ediabas_drain_read");
    await reached;
    const before = agent.requests.length;
    const second = await c.call("ediabas_drain_read");
    expect(second.isError).toBe(true);
    expect(second.text.split("\n\n")[0]).toBe(
      "[ediabas_busy] Another ediabas_drain_read call is still running on this Mac; nothing was sent for this one. Wait for the other call's answer, then ask again once if the result is still needed.",
    );
    expect(agent.requests).toHaveLength(before);
    release();
    expect((await first).isError).toBeFalsy();
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
