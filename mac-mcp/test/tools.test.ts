import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTICE_ENTRIES_MAX } from "../src/approvalWatch.js";
import { KeepAwake } from "../src/keepAwake.js";
import { createAppServer } from "../src/server.js";
import { loadConfig, type ExpectedModules } from "../src/config.js";
import { wrongService } from "../src/errors.js";
import { localTime } from "../src/formatCommon.js";
import { PolicyGuard } from "../src/policy.js";
import { SnapshotStore } from "../src/snapshotStore.js";
import type { ExecFileFn } from "../src/vmAddress.js";
import { AGENT_TOKEN, LOOPBACK_BRIDGE, healthBody, startFakeAgent, type FakeAgent } from "./fixtures.js";
import { agentErr, defaultResponders, jobResult, jobsResponder, phase2Health, sendingCode, stubHandler, type Reply, type Responder } from "./stubAgent.js";

let dir: string;
let agent: FakeAgent;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ediabas-tools-"));
  agent = await startFakeAgent(stubHandler());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await agent.close();
  await rm(dir, { recursive: true, force: true });
});

interface Setup {
  env?: Record<string, string>;
  policy?: PolicyGuard;
  fetch?: typeof fetch;
  ediabasTimeoutMs?: number;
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
}

const NVE_VOLTAGE = [{ ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" }];

async function connect(s: Setup = {}) {
  const auditPath = join(dir, "logs", "audit.log");
  // These tests drive the VM agent; native is the default backend, so they name vm.
  const env = { EDIABAS_BACKEND: "vm", EDIABAS_AGENT_URL: agent.url, EDIABAS_AGENT_TOKEN: AGENT_TOKEN, EDIABAS_AUDIT_LOG: auditPath, ...s.env };
  const { config: loaded } = loadConfig(env, dir);
  const config = { ...loaded, voltageSources: s.voltageSources ?? [], expectedSilent: s.expectedSilent ?? [], battery: s.battery ?? {}, expectedModules: s.expectedModules ?? loaded.expectedModules, preflight: s.preflight ?? loaded.preflight, preflightExceptions: s.preflightExceptions ?? loaded.preflightExceptions, trendCodes: s.trendCodes ?? loaded.trendCodes, moduleLabels: s.moduleLabels ?? loaded.moduleLabels, optionChecks: s.optionChecks ?? loaded.optionChecks };
  const logs: string[] = [];
  const execFile = vi.fn<ExecFileFn>(async (file) => {
    if (file === "/usr/bin/security") return AGENT_TOKEN + "\n";
    throw new Error(`unexpected command ${file}`);
  });
  const server = createAppServer(config, {
    execFile,
    readFile: async () => "",
    networkInterfaces: () => LOOPBACK_BRIDGE as never,
    log: (m) => logs.push(m),
    policy: s.policy,
    fetch: s.fetch,
    ediabasTimeoutMs: s.ediabasTimeoutMs,
    now: s.now,
    keepAwake: s.keepAwake,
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

function override(key: string, r: Responder): void {
  agent.setHandler(stubHandler({ [key]: r }));
}

/** The pre-flight's read of a job's code: describe-file of one job (ediabas_describe's job view asks the same). */
const isJobFileRead = (r: { path: string }) => r.path.startsWith("/ediabas/describe-file?") && new URL(r.path, "http://stub").searchParams.has("job");

/** Requests other than discovery's /hello probe and /health, with or without describe-file reads of one job (the pre-flight's). */
function toolRequests(o: { jobFileReads?: boolean } = {}): FakeAgent["requests"] {
  return agent.requests.filter((r) => r.path !== "/health" && !r.path.startsWith("/hello?") && (o.jobFileReads === true || !isJobFileRead(r)));
}

const brokenPolicy = () => PolicyGuard.load("/nonexistent/policy.json");

describe("tool list", () => {
  it("has exactly the tools in docs/tools.md, all read-only", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "ediabas_census",
        "ediabas_changes",
        "ediabas_describe",
        "ediabas_fault_history",
        "ediabas_fault_text",
        "ediabas_find_jobs",
        "ediabas_job",
        "ediabas_session_report",
        "ediabas_jobs",
        "ediabas_list_ecus",
        "ediabas_module_check",
        "ediabas_read_faults",
        "ediabas_sweep",
        "ediabas_trend",
        "ediabas_vehicle_status",
        "ediabas_watch",
        "vm_health",
        "vm_list_windows",
        "vm_logs_list",
        "vm_logs_read",
        "vm_screenshot",
      ].sort(),
    );
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(t.title).toBeTruthy();
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName.ediabas_job!.inputSchema.properties ?? {}).sort()).toEqual(["args", "ecu", "job", "raw", "results", "timeoutSeconds"]);
    expect(Object.keys(byName.ediabas_read_faults!.inputSchema.properties ?? {}).sort()).toEqual(["details", "ecus", "includeInfoMemory"]);
    expect(Object.keys(byName.ediabas_jobs!.inputSchema.properties ?? {}).sort()).toEqual(["jobs", "raw", "timeoutSeconds"]);
    expect(Object.keys(byName.ediabas_describe!.inputSchema.properties ?? {}).sort()).toEqual(["ecu", "filter", "fromFile", "job", "namesOnly", "table"]);
    expect(Object.keys(byName.vm_logs_read!.inputSchema.properties ?? {}).sort()).toEqual(["grep", "length", "offset", "path", "tailBytes"]);
    expect(Object.keys(byName.vm_screenshot!.inputSchema.properties ?? {}).sort()).toEqual(["maxEdge", "window"]);
    expect(Object.keys(byName.ediabas_sweep!.inputSchema.properties ?? {}).sort()).toEqual(["budgetSeconds", "details", "includeInfoMemory", "restart"]);
    expect(Object.keys(byName.ediabas_census!.inputSchema.properties ?? {}).sort()).toEqual(["budgetSeconds", "restart"]);
    expect(Object.keys(byName.ediabas_fault_history!.inputSchema.properties ?? {}).sort()).toEqual(["code", "ecu", "includeInfoMemory"]);
    expect(Object.keys(byName.ediabas_module_check!.inputSchema.properties ?? {}).sort()).toEqual(["session"]);
    expect(Object.keys(byName.ediabas_trend!.inputSchema.properties ?? {}).sort()).toEqual(["last", "save"]);
  });
});

describe("error results", () => {
  it("start with their code in brackets", async () => {
    const { call } = await connect();
    const refused = await call("ediabas_job", { ecu: "NVE_65", job: "FS_LOESCHEN" });
    expect(refused.text).toMatch(/^\[job_not_allowed\] Refused by the job policy/);
    override("POST /ediabas/job", () => agentErr(409, "cable_in_use", "x", null));
    const busy = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(busy.text).toMatch(/^\[cable_in_use\] The diagnostic cable is in use/);
    const bad = await call("vm_logs_read", { path: "C:\\x.log", offset: 5 });
    expect(bad.text).toMatch(/^\[invalid_arguments\] /);
  });

  it("a wrong service names the host and port, never URL credentials", () => {
    const e = wrongService("http://u:p@1.2.3.4:8765");
    expect(e.code).toBe("wrong_service");
    expect(e.message).toContain("1.2.3.4:8765");
    expect(e.message).not.toContain("u:p");
  });

  it("gives a job request that may have run its own code", async () => {
    agent.setHandler((req, res) => {
      if (req.url === "/health" || req.url?.startsWith("/hello?")) stubHandler()(req, res);
      else req.socket.destroy();
    });
    const { call, auditLines } = await connect();
    await call("vm_health");
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[ediabas_request_lost\] The connection to the VM agent broke/);
    expect((await auditLines()).at(-1)).toContain("\tediabas_request_lost\t");
  });
});

describe("vm_health", () => {
  it("shows the agent's features and policy version against the Mac's", async () => {
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Agent features: ediabas, capture, logs");
    expect(r.text).toMatch(/Job policy: agent version 7; Mac version 7 \(sha256 [0-9a-f]{12}\)\./);
    expect(r.text).not.toMatch(/WARNING: the agent's job policy/);
    expect(r.text).toMatch(/Job policy: .*\nPolicy revision: 2026-12-03 \(0\.14\.0\): /);
  });

  it("starts with this server's version from package.json and its start time", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const { call } = await connect({ now: () => new Date(2026, 10, 22, 9, 5, 7).getTime() });
    const r = await call("vm_health");
    expect(r.text.split("\n")[0]).toBe(`Mac server ${pkg.version}, started 2026-11-22 09:05:07`);
    // The stub agent reports 0.1.0.
    expect(r.text).toContain(`the Mac server (${pkg.version}) and the agent (0.1.0) are different versions. The agent in the VM is the older side.`);
  });

  it("warns when the agent's policy version differs", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody({ policyVersion: 2, capabilities: ["ediabas"] }) }));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.text).toMatch(/WARNING: the agent's job policy \(version 2\) differs from this Mac's \(version 7\)/);
    expect(r.text).toMatch(/Update line/);
  });

  it("warns about an agent still on policy version 1 (no description-screen ignore list)", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody({ policyVersion: 1, capabilities: ["ediabas"] }) }));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.text).toMatch(/WARNING: the agent's job policy \(version 1\) differs from this Mac's \(version 7\)/);
    expect(r.text).toMatch(/Update line/);
  });

  it("tolerates an older agent without the new fields", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody() }));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/Agent features: not reported/);
    expect(r.text).toMatch(/agent does not report one/);
  });

  it("says whether EDIABAS is loaded when the agent reports it", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody({ ediabas: { dllPath: "C:\\EDIABAS\\BIN\\api32.dll", dllFound: true, loaded: false } }) }));
    const { call } = await connect();
    expect((await call("vm_health")).text).toMatch(/EDIABAS: not loaded .*about 10 s longer/);
  });

  it("says when the Mac's policy could not be loaded", async () => {
    const { call } = await connect({ policy: brokenPolicy() });
    expect((await call("vm_health")).text).toMatch(/Mac could not be loaded, so every EDIABAS tool refuses/);
  });
});

describe("vm_screenshot", () => {
  it("returns an image and a one-line caption", async () => {
    const { call } = await connect();
    const r = await call("vm_screenshot", { window: "INPA" });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(Buffer.from(r.content[0]!.data!, "base64")).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]));
    expect(r.text).toBe('Window "INPA - BMW Group ü" (0x000A0B2C), 1280x800, captured with printwindow.');
    expect(r.text.split("\n")).toHaveLength(1);
    const req = toolRequests()[0]!;
    expect(req.path).toBe("/screen/capture?window=INPA&maxEdge=1600");
  });

  it("defaults to the desktop", async () => {
    const { call } = await connect();
    const r = await call("vm_screenshot", { maxEdge: 800 });
    expect(r.text).toMatch(/^Desktop, 1280x800/);
    expect(toolRequests()[0]!.path).toBe("/screen/capture?window=desktop&maxEdge=800");
  });

  it("rejects maxEdge out of range without a request", async () => {
    const { call } = await connect();
    const r = await call("vm_screenshot", { maxEdge: 100 });
    expect(r.isError).toBe(true);
    expect(toolRequests()).toHaveLength(0);
  });

  it.each([
    ["window_not_found", 404, null, /vm_list_windows/],
    ["window_minimized", 409, { handle: "0x1", title: "INPA" }, /"INPA" is minimised.*Ask the user to restore it/],
    ["desktop_unavailable", 503, null, /locked.*log in to or unlock/],
    ["capture_busy", 503, null, /^\[capture_busy\] (?![\s\S]*locked)Another screenshot is still being taken in the VM; try again in a moment\./],
    ["capture_failed", 500, null, /^\[capture_failed\] (?![\s\S]*locked)The window could not be captured/],
  ] as const)("maps %s", async (code, status, details, msg) => {
    override("GET /screen/capture", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("vm_screenshot", { window: "INPA" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });

  it("treats a non-image 200 as a bad response", async () => {
    override("GET /screen/capture", () => ({ status: 200, body: { not: "an image" } }));
    const { call } = await connect();
    const r = await call("vm_screenshot");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/did not match the expected format/);
  });
});

describe("vm_logs_list / vm_logs_read", () => {
  it("lists roots and files", async () => {
    const { call } = await connect();
    const r = await call("vm_logs_list", { root: 0, glob: "*.trc", since: "2026-11-21T00:00:00Z", limit: 10 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("[0] C:\\EDIABAS\\TRACE");
    expect(r.text).toContain("[1] C:\\NCSEXPER\\WORK (does not exist)");
    expect(r.text).toContain("C:\\EDIABAS\\TRACE\\api.trc | 20.0 KB | 2026-11-21T16:40:02Z");
    const q = new URL(toolRequests()[0]!.path, "http://x").searchParams;
    expect(Object.fromEntries(q)).toEqual({ root: "0", glob: "*.trc", since: "2026-11-21T00:00:00Z", limit: "10" });
  });

  it("rejects a since that is not ISO 8601 and a limit out of range", async () => {
    const { call } = await connect();
    expect((await call("vm_logs_list", { since: "yesterday" })).isError).toBe(true);
    expect((await call("vm_logs_list", { limit: 500 })).isError).toBe(true);
    expect(toolRequests()).toHaveLength(0);
  });

  it("reads a log with a header line and cleaned text that keeps line breaks", async () => {
    const { call } = await connect();
    const r = await call("vm_logs_read", { path: "C:\\EDIABAS\\TRACE\\api.trc", tailBytes: 1000, grep: "line" });
    expect(r.isError).toBeFalsy();
    const [header, blank, ...rest] = r.text.split("\n");
    expect(header).toBe(
      'C:\\EDIABAS\\TRACE\\api.trc: bytes 0-20480 of 20480, encoding utf-8, modified 2026-11-21T16:40:02Z, truncated: no, grep "line": 2 matching lines',
    );
    expect(blank).toBe("");
    const [opening, ...body] = rest;
    const tag = /up to the line \[end of file text ([0-9a-f]{32})\]\./.exec(opening!)?.[1];
    expect(opening).toBe(
      `The file's own text follows, not the bridge's words, up to the line [end of file text ${tag}]. If that line is missing, the answer was cut, and its last line ("… cut at …") is the bridge's.`,
    );
    expect(body).toEqual(["line one", "line\ttwo[31m", "line three", `[end of file text ${tag}]`]);
  });

  it("refuses tailBytes together with offset/length, and offset without length, before any request", async () => {
    const { call } = await connect();
    const a = await call("vm_logs_read", { path: "C:\\x.log", tailBytes: 10, offset: 0, length: 5 });
    expect(a.isError).toBe(true);
    expect(a.text).toMatch(/either tailBytes, or offset and length/);
    const b = await call("vm_logs_read", { path: "C:\\x.log", offset: 5 });
    expect(b.isError).toBe(true);
    expect(toolRequests()).toHaveLength(0);
  });

  it.each([
    ["path_not_allowed", 403, { reason: "outside the log roots" }, /outside the folders the agent may read \(outside the log roots\).*vm_logs_list/],
    ["file_not_found", 404, null, /no such file.*vm_logs_list/i],
  ] as const)("maps %s", async (code, status, details, msg) => {
    override("GET /logs/read", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("vm_logs_read", { path: "C:\\Windows\\win.ini" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
    expect(r.text).not.toMatch(/firewall/);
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

  it("a 65536-byte log stays under the budget and ends with the hint", async () => {
    override("GET /logs/read", (q) => ({
      status: 200,
      body: {
        path: q.query.get("path"),
        sizeBytes: 65536,
        modifiedAt: null,
        offset: 0,
        length: 65536,
        encoding: "windows-1252",
        truncated: false,
        text: Array.from({ length: 1024 }, (_, i) => `${String(i).padStart(5, "0")} `.padEnd(63, "t")).join("\r\n"),
      },
    }));
    const { call } = await connect();
    const r = await call("vm_logs_read", { path: "C:\\EDIABAS\\TRACE\\api.trc", tailBytes: 65536 });
    expect(r.text.length).toBeLessThanOrEqual(BUDGET);
    expect(r.text.split("\n").at(-1)).toMatch(/^… cut at \d+ of \d+ characters\. .*(tailBytes|offset and length).*grep/);
    // Cut, the closing line is gone and the budget's line is last, as the opening line says.
    expect(r.text.split("\n")[2]).toMatch(/^The file's own text follows, .*If that line is missing, the answer was cut/);
    expect(r.text).not.toMatch(/^\[end of file text /m);
  });

  it("vm_logs_read reads 16384 bytes from the end by default and at most 65536", async () => {
    const { call } = await connect();
    await call("vm_logs_read", { path: "C:\\a.trc" });
    expect(new URL(toolRequests()[0]!.path, "http://x").searchParams.get("tailBytes")).toBe("16384");
    expect((await call("vm_logs_read", { path: "C:\\a.trc", tailBytes: 65537 })).isError).toBe(true);
    expect((await call("vm_logs_read", { path: "C:\\a.trc", offset: 0, length: 65537 })).isError).toBe(true);
    expect(toolRequests()).toHaveLength(1);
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

  it("ediabas_find_jobs does not ask for job code; ediabas_describe does", async () => {
    const { call } = await connect();
    await call("ediabas_find_jobs", { ecus: ["N62_TUE"], terms: ["FBD"] });
    const find = toolRequests().filter((q) => q.path.startsWith("/ediabas/describe-file"));
    expect(find.length).toBeGreaterThan(0);
    for (const q of find) expect(q.path).not.toContain("code=");
    expect(find[0]!.path).toContain("detail=true");
    await call("ediabas_describe", { ecu: "N62_TUE" });
    expect(toolRequests().filter((q) => q.path.startsWith("/ediabas/describe-file")).at(-1)!.path).toContain("code=true");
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
    ["cable_in_use", 409, { processes: [{ name: "INPALOAD", pid: 4312 }, { name: "NcsDummy", pid: 77 }] }, /in use by INPALOAD \(pid 4312\), NcsDummy \(pid 77\)\. Ask the user to close it/],
    ["ediabas_unavailable", 503, { reason: "api32.dll missing" }, /could not be started in the VM \(api32.dll missing\)/],
    // As seen at the desk on 2026-11-21: describing a real SGBD with the cable unplugged.
    ["cable_not_found", 502, { errorCode: 28, errorText: "IFH-0018: INITIALIZATION ERROR" }, /\(EDIABAS error 28: IFH-0018: INITIALIZATION ERROR\): the K\+DCAN cable is not connected to the VM\..*pass it through to the Windows VM in UTM\. Do not retry until the user says it is connected\./],
    [
      "telegram_not_allowed",
      403,
      { function: "SENDECUTEL", concept: "010F", frame: "83 12 F1 14 FF FF", reason: "service" },
      /^\[telegram_not_allowed\] The agent's telegram check refused what EDIABAS sent \(SENDECUTEL, telegram 83 12 F1 14 FF FF, concept 010F, reason service\)\..*refuses every EDIABAS request until it is restarted.*Never retry, and do not look for another job, ECU or tool.*Tell the user exactly what was refused/,
    ],
    [
      "telegram_check_unavailable",
      503,
      { reason: "IfhTrace in C:\\EDIABAS\\BIN\\EDIABAS.INI is \"0\"; it must be 3 or more" },
      /^\[telegram_check_unavailable\] The agent's telegram check could not run \(IfhTrace in .*\)\..*IfhTrace = 3 in the VM's EDIABAS\.INI.*the user's to edit, never yours\..*Do not retry until the user says it is fixed\./,
    ],
  ] as const)("maps %s", async (code, status, details, msg) => {
    override("GET /ediabas/describe", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NOPE", job: code === "job_not_found" ? "NOPE" : undefined, fromFile: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });
});

describe("ediabas_describe fromFile", () => {
  const SOURCE = "(read from the SGBD file N62_TUE.prg in the VM; EDIABAS was not used and nothing was sent to the car)";

  it("lists jobs from the file, says where they came from, and lists the tables", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", fromFile: true });
    expect(r.isError).toBeFalsy();
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("N62_TUE: 2 jobs, 1 runnable through the bridge.");
    expect(lines[1]).toBe(SOURCE);
    expect(lines[2]).toBe("(sends: from each job's code by the bridge's analyser; shown only, it decides nothing, and a clean result is not a proof)");
    expect(lines[3]).toBe("File: ECU ME9.2.2 TUE fuer NG-Motoren; REVISION 5.003");
    const i = lines.findIndex((l) => l.startsWith("STATUS_IBS_MESSWERTE [runnable] — "));
    expect(lines[i + 1]).toBe("    sends $22 ReadDataByCommonIdentifier (read)");
    expect(lines[i + 3]).toBe("    ! sends $31 StartRoutineByLocalIdentifier (control): more than a read");
    expect(r.text).toContain("STATUS_IBS_MESSWERTE [runnable] — Auslesen von Temperatur");
    expect(r.text).toContain("STEUERN_BATTERIETAUSCH_REGISTRIEREN [not allowed (Mac policy rule deny.substring:STEUER)]");
    expect(r.text).toContain("Tables (read one with table): FORTTEXTE, FUMWELTTEXTE");
    const req = toolRequests().find((q) => q.path.startsWith("/ediabas/describe-file"))!;
    expect(req.path).toMatch(/^\/ediabas\/describe-file\?ecu=N62_TUE&code=true$/);
    expect(toolRequests().some((q) => q.path.startsWith("/ediabas/describe?"))).toBe(false);
  });

  it("describes one job from the file", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", job: "FS_LESEN_DETAIL", fromFile: true });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[1]).toBe(SOURCE);
    expect(r.text).toContain("F_CODE (int) — gewaehlter Fehlercode");
    const lines = r.text.split("\n");
    expect(lines[2]).toMatch(/^Description: /);
    expect(lines[3]).toMatch(/^Sends: \$22 ReadDataByCommonIdentifier \(read\) \(sends: from the job's code/);
    expect(toolRequests({ jobFileReads: true }).find((q) => q.path.startsWith("/ediabas/describe-file"))!.path).toContain("code=true");
  });

  it("reads a table, filtered", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", fromFile: true, table: "FORTTEXTE", filter: "2DED" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toBe(
      ["N62_TUE table FORTTEXTE: 1 row of 316 matching \"2DED\".", SOURCE, "ORT | ORTTEXT", "0x2DED | CDKPMRUHV - Powermanagement, Ruhestromüberwachung"].join("\n"),
    );
    expect(toolRequests().find((q) => q.path.startsWith("/ediabas/describe-file"))!.path).toContain("table=FORTTEXTE");
  });

  it.each([[{ table: "X", fromFile: false }], [{ table: "X", job: "IDENT" }]])("refuses table with fromFile: false, or with job: %o", async (extra) => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", ...extra });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] `table` reads the SGBD file: it needs fromFile \(the default\) and no `job`\. Nothing was sent to the VM\./);
    expect(toolRequests()).toHaveLength(0);
  });

  it.each([
    ["sgbd_unreadable", 422, { ecu: "D_MOTOR", reason: "group_file" }, /D_MOTOR is a group file: the car decides which SGBD it stands for.*Nothing was sent\./],
    ["sgbd_unreadable", 422, { ecu: "X", reason: "not an EDIABAS object file" }, /could not read X's SGBD file \(not an EDIABAS object file\)\. Nothing was sent/],
    ["table_not_found", 404, { ecu: "N62_TUE", job: "NOPE" }, /N62_TUE has no table NOPE\. ediabas_describe with fromFile lists the file's tables/],
  ] as const)("maps %s", async (code, status, details, msg) => {
    override("GET /ediabas/describe-file", () => agentErr(status, code, "x", details));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "X", fromFile: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
  });

  it("is the default: no fromFile reads the file, fromFile: false asks EDIABAS", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE" });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[1]).toBe(SOURCE);
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file"]);
    await call("ediabas_describe", { ecu: "NVE_65", fromFile: false });
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file", "/ediabas/describe"]);
  });

  it("namesOnly without fromFile: false reads the file and says namesOnly was ignored", async () => {
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "NVE_65", namesOnly: true });
    const lines = r.text.split("\n");
    expect(lines[1]).toBe("(namesOnly applies only with fromFile: false)");
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file"]);
  });

  it("a group file's error says fromFile: false describes it through EDIABAS", async () => {
    override("GET /ediabas/describe-file", () => agentErr(422, "sgbd_unreadable", "x", { ecu: "D_MOTOR", reason: "group_file" }));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "D_MOTOR" });
    expect(r.text).toContain("fromFile: false");
  });

  it("a 0.8.0 agent rejecting the code parameter as unknown is agent_outdated, not a malformed request", async () => {
    override("GET /ediabas/describe-file", () => agentErr(400, "bad_request", "Unknown query parameter 'code'.", { parameter: "code" }));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[agent_outdated\]/);
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/ediabas/describe-file"]);
  });

  it("a bad_request for another parameter stays bad_request", async () => {
    override("GET /ediabas/describe-file", () => agentErr(400, "bad_request", "Unknown query parameter 'x'.", { parameter: "x" }));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE" });
    expect(r.text).toMatch(/^\[bad_request\]/);
  });

  it("an older agent without the endpoint is agent_outdated", async () => {
    override("GET /ediabas/describe-file", () => agentErr(404, "not_found", "No such endpoint.", null));
    const { call } = await connect();
    const r = await call("ediabas_describe", { ecu: "N62_TUE", fromFile: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[agent_outdated\]/);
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
    [13, "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED", false, false, "points at the cable before the ECU"],
    [13, null, false, false, "points at the cable before the ECU"],
    [16, "IFH-0006: COMMAND NOT ACCEPTED", false, false, "after it is unplugged and plugged back in"],
    [48, "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED", false, false, "after the Mac sleeps"],
    [48, null, false, false, "after the Mac sleeps"],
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

describe("ediabas_describe text", () => {
  it("says it needs the cable, can be slow, and ignores filter with job", async () => {
    const { client } = await connect();
    const d = (await client.listTools()).tools.find((t) => t.name === "ediabas_describe")!.description!;
    expect(d).toMatch(/needs the cable attached to the VM/);
    expect(d).toMatch(/tens of seconds/);
    expect(d).toMatch(/`filter` is ignored when `job` is given/);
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
  it("sends one POST /ediabas/jobs and prints each reading's fields as returned, and per-reading errors", async () => {
    const { call, auditLines } = await connect({ voltageSources: NVE_VOLTAGE });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Ignition (UTILITY STATUS_ZUENDUNG): job status OKAY; STAT_ZUENDUNG=1");
    expect(r.text).toContain("Cable supply (UTILITY STATUS_UBATT; from the cable, not a battery reading): job status OKAY; STAT_UBATT=12480");
    expect(r.text).toContain("Voltage (NVE_65 STATUS_BORDNETZSPANNUNG): job status OKAY; STAT_SPANNUNG_WERT=12.4");
    expect(r.text).toContain("Cable KL30 (TMODE LESE_SPANNUNG_KL30; from the cable, not a battery reading): job status OKAY; SPANNUNG_KL30=12510");
    expect(r.text).toMatch(/Cable KL15 .*error: \[ediabas_error\] EDIABAS reported error 19: IFH-0009: NO RESPONSE FROM CONTROLUNIT/);
    const sent = toolRequests();
    expect(sent.map((q) => `${q.method} ${q.path}`)).toEqual(["POST /ediabas/jobs"]);
    expect(JSON.parse(sent[0]!.body).items).toEqual([
      { ecu: "UTILITY", job: "STATUS_ZUENDUNG" },
      { ecu: "UTILITY", job: "STATUS_UBATT" },
      { ecu: "NVE_65", job: "STATUS_BORDNETZSPANNUNG" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL30" },
      { ecu: "TMODE", job: "LESE_SPANNUNG_KL15" },
    ]);
    expect((await auditLines())[0]).toMatch(/\tediabas_vehicle_status\tok\t\d+\tecu=UTILITY,UTILITY,NVE_65,TMODE,TMODE\tjob=STATUS_ZUENDUNG,STATUS_UBATT,STATUS_BORDNETZSPANNUNG,LESE_SPANNUNG_KL30,LESE_SPANNUNG_KL15$/);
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
    agent.setHandler(stubHandler({ ...routes, "GET /health": () => ({ status: 200, body: phase2Health({ approvals: approvals(entries, "bbbbbbbbbbbb") }) }) }));
    return c;
  };

  it("a VM-controlled list of any length gives a capped notice and leaves the tool's text its budget", async () => {
    const many = Array.from({ length: 3000 }, (_, i) => `NVE_65:STATUS_${String(i).padStart(5, "0")}@b8ae0dd9d242`);
    const { call } = await changeApprovals(many);
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text.startsWith("[approvals changed] reviewedJobs in the VM changed")).toBe(true);
    expect(r.text).toContain("NVE_65:STATUS_00000@b8ae0dd9d242");
    expect(r.text).toContain(`... and ${3000 - NOTICE_ENTRIES_MAX} more;`);
    expect(r.text).not.toContain("NVE_65:STATUS_02999@b8ae0dd9d242");
    expect(r.text).toContain("NVE_65 IDENT: job status OKAY");
    expect(r.text).not.toContain("… cut at");
  });

  it("on an error result the error's [code] comes first, then the notice, then the car-session line", async () => {
    const { call } = await changeApprovals(["D_MOTOR:IDENT@7b69322a754f"], {
      "POST /ediabas/job": () => agentErr(409, "cable_in_use", "INPA holds the cable.", { processes: [{ name: "INPALOAD", pid: 4312 }] }),
    });
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[cable_in_use\] [^\n]+\n\n\[approvals changed\] reviewedJobs in the VM changed since [^:]+:[^:]+:[^:]+: added D_MOTOR:IDENT@7b69322a754f; removed NVE_65:STATUS_X@b8ae0dd9d242; now 1 pinned\. Only the owner should change it\.\n\nCar session: /);
  });

  it("on a success result the notice stays first", async () => {
    const { call } = await changeApprovals(["D_MOTOR:IDENT@7b69322a754f"]);
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^\[approvals changed\] [^\n]+\n\nNVE_65 IDENT: job status OKAY[\s\S]*\n\nCar session: [^\n]+$/);
  });

  it("flags a change between two ediabas_job calls, and the audit line says so", async () => {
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
    expect(second.text.startsWith("[approvals changed] reviewedJobs in the VM changed")).toBe(true);
    expect(second.text).toContain("D_MOTOR:IDENT@7b69322a754f");
    const lines = await auditLines();
    expect(lines[0]).not.toContain("approvals_changed");
    expect(lines[1]).toMatch(/\tediabas_job\tok\t\d+\tecu=NVE_65\tjob=IDENT\tapprovals_changed=1$/);
    const third = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(third.text).not.toContain("[approvals changed]");
  });

  it("refuses every ediabas call with [policy_mismatch] when the agent's policy hash differs, and sends nothing to /ediabas/*", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: "0".repeat(64) }) }));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[policy_mismatch\] The agent's job policy \(sha256 000000000000\) differs from this Mac's \([0-9a-f]{12}\)\. They must carry the same policy\/policy\.json\. The agent in the VM is the older side\. /);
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

  it("names the Mac server as the older side when the agent's policy version is newer", async () => {
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: "0".repeat(64), policyVersion: 99 }) }));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[policy_mismatch\]/);
    expect(r.text).toContain("The Mac server is the older side. Quit Claude completely (Cmd+Q)");
    expect(r.text).toContain("dev/update-mac.sh");
    expect(r.text).not.toContain("Update line");
  });

  it("runs the job when the agent reports no policy hash, or the same one", async () => {
    const { call } = await connect();
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
    const same = PolicyGuard.load().sha256!;
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: same }) }));
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
  });

  it("vm_health shows both hashes", async () => {
    const same = PolicyGuard.load().sha256!;
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: "0".repeat(64) }) }));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.text).toContain("sha256 000000000000");
    expect(r.text).toContain(`sha256 ${same.slice(0, 12)}`);
    expect(r.text).toContain("WARNING");
  });

  it("a health failure before an ediabas call gives the tool's usual unreachable error", async () => {
    agent.setHandler((req) => req.socket.destroy());
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[/);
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
    expect((await auditLines())[0]).toMatch(/\tediabas_job\tok\t\d+\tecu=nve_65\tjob=ident$/);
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
    const fetchSpy = vi.fn<typeof fetch>((...a) => fetch(...a));
    const { call, auditLines } = await connect({ fetch: fetchSpy });
    const r = await call("ediabas_job", { ecu, job, args });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`rule ${rule}`);
    expect(r.text).toMatch(/Nothing was sent to the VM/);
    expect(r.text).toMatch(/do not look for another job, ECU or tool/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(agent.requests).toHaveLength(0);
    const line = (await auditLines())[0]!;
    expect(line).toContain("\tediabas_job\tjob_not_allowed\t");
    expect(line).toContain(`\tecu=${ecu}\t`);
    expect(line).toContain(`\trule=${rule}`);
  });

  it("refuses every ediabas_* tool with policy_unavailable when the policy cannot be loaded, with zero requests", async () => {
    const fetchSpy = vi.fn<typeof fetch>((...a) => fetch(...a));
    const { call, logs } = await connect({ policy: brokenPolicy(), fetch: fetchSpy });
    expect(logs.some((l) => /job policy not loaded/.test(l))).toBe(true);
    for (const [tool, args] of [
      ["ediabas_list_ecus", {}],
      ["ediabas_describe", { ecu: "NVE_65" }],
      ["ediabas_vehicle_status", {}],
      ["ediabas_job", { ecu: "NVE_65", job: "IDENT" }],
      ["ediabas_read_faults", { ecus: ["NVE_65"] }],
      ["ediabas_changes", {}],
      ["ediabas_session_report", {}],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text).toMatch(/job policy file could not be loaded/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["job_not_allowed", 403, { ecu: "NVE_65", job: "STATUS_X", rule: "deny.token:START" }, /agent refused NVE_65 STATUS_X under its job policy \(rule deny.token:START\)/],
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "Startet\u0007 den Test", matched: ["start"] }, /matched: start\)\. Description: "Startet\s+den Test"\. The user decides/],
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "", matched: [] }, /has no description/],
    ["job_needs_review", 403, { ecu: "NVE_65", job: "STATUS_X", description: "Jobbeschreibung", matched: [] }, /^(?![\s\S]*suggests)[\s\S]*description has nothing in it but a label \("Jobbeschreibung"\), so the agent cannot tell that it only reads/],
    [
      "ediabas_error",
      502,
      { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" },
      /^\[ediabas_error\] (?![\s\S]*UTM)EDIABAS reported error 19: IFH-0009: NO RESPONSE FROM CONTROLUNIT\. The cable works but this ECU did not answer: the ignition is off, the module is not fitted, asleep or unpowered \(fuse pulled or supply fault\), or this SGBD does not match the module fitted\./,
    ],
    // The code in the text wins when the number is missing.
    ["ediabas_error", 502, { errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" }, /The cable works but this ECU did not answer/],
    [
      "ediabas_error",
      502,
      { errorCode: 12, errorText: "IFH-0002: NO RESPONSE FROM INTERFACE" },
      /^\[ediabas_error\] (?![\s\S]*ECU did not answer)EDIABAS reported error 12: IFH-0002: NO RESPONSE FROM INTERFACE\. The cable itself did not answer, so nothing reached the car: .*OBD port.*UTM's USB menu/,
    ],
    [
      "ediabas_error",
      502,
      { errorCode: 13, errorText: "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED" },
      /^\[ediabas_error\] (?![\s\S]*(ECU did not answer|D_MOTOR|identification))EDIABAS reported error 13: IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED\. The exchange with the cable failed, which points at the cable before the ECU: at the desk every job on a real SGBD or group file gave this with the cable in the VM but not plugged into the car\. .*OBD port.*If both are fine and the ignition is on, this module may not have answered; say so rather than retrying\./,
    ],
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
      { errorCode: 16, errorText: "IFH-0006: COMMAND NOT ACCEPTED" },
      /^\[ediabas_error\] EDIABAS reported error 16: IFH-0006: COMMAND NOT ACCEPTED\. The cable may not be attached to the VM: after it is unplugged and plugged back in, UTM does not hand it back by itself \(the user ticks it in UTM's USB menu\)\. Otherwise the ECU did not answer/,
    ],
    [
      "ediabas_error",
      502,
      { errorCode: 48, errorText: "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED" },
      /^\[ediabas_error\] EDIABAS reported error 48: IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED\. The cable may not be attached to the VM: after the Mac sleeps, UTM hands it back to the Mac \(the user ticks it in UTM's USB menu\)\. Otherwise the ECU did not answer/,
    ],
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
    ["cable_in_use", 409, null, /in use by a BMW tool in the VM/],
    ["cable_not_found", 502, { errorCode: 28, errorText: "IFH-0018: INITIALIZATION ERROR" }, /^\[cable_not_found\] (?![\s\S]*ECU did not answer)[\s\S]*cable is not connected to the VM/],
    ["cable_not_found", 502, null, /^\[cable_not_found\] EDIABAS could not initialise the diagnostic interface: the K\+DCAN cable/],
  ] as const)("maps the agent's %s", async (code, status, details, msg) => {
    override("POST /ediabas/job", () => agentErr(status, code, "agent message", details));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_X" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
    expect(r.text).not.toMatch(/firewall/);
    expect((await auditLines())[0]).toContain(`\t${code}\t`);
  });

  it.each([
    [
      "a BMW tool started during the request",
      "A BMW tool started during the request (INPALOAD pid 4312); no further jobs are started.",
      /^\[not_run\] Not run: the agent said: "A BMW tool started during the request \(INPALOAD pid 4312\); no further jobs are started\."/,
    ],
    [
      "the time limit",
      "The request reached its 60 s limit before IDENT started.",
      /^\[not_run\] Not run: the agent said: "The request reached its 60 s limit before IDENT started\."/,
    ],
    [
      "an earlier job that ignored apiBreak",
      "An earlier job did not stop after apiBreak; no further jobs are started.",
      /^\[not_run\] Not run: the agent said: "An earlier job did not stop after apiBreak/,
    ],
  ] as const)("passes the agent's reason through for a 503 not_run (%s)", async (_why, message, msg) => {
    override("POST /ediabas/job", () => agentErr(503, "not_run", message, null));
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(msg);
    if (!/limit/.test(message)) expect(r.text).not.toMatch(/overall time limit/);
    expect((await auditLines())[0]).toContain("\tnot_run\t");
  });

  it("says not_run without a reason when the agent gave none", async () => {
    override("POST /ediabas/job", () => agentErr(503, "not_run", "", null));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/^\[not_run\] Not run: the agent did not start this job and gave no reason\./);
  });

  it("shows that the agent must be restarted when EDIABAS is stuck", async () => {
    override("POST /ediabas/job", () =>
      agentErr(503, "ediabas_unavailable", "EDIABAS cannot be used", {
        reason: "an earlier job did not stop after apiBreak; the agent must be restarted",
      }),
    );
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.text).toMatch(/did not stop after apiBreak; the agent must be restarted/);
  });

  it("maps a 404 not_found (an older agent without the endpoint) to agent_outdated", async () => {
    agent.setHandler((req, res) => {
      if (req.url === "/health" || req.url?.startsWith("/hello?")) stubHandler()(req, res);
      else res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "not_found", message: "No such path." } }));
    });
    const { call, auditLines } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/does not have this feature yet.*Update line/);
    expect((await auditLines())[0]).toContain("\tagent_outdated\t");
  });

  it("does not re-send an EDIABAS call that timed out", async () => {
    agent.setHandler((req, res) => {
      if (req.url === "/health" || req.url?.startsWith("/hello?")) stubHandler()(req, res);
      // never answers
    });
    const { call } = await connect({ ediabasTimeoutMs: 200 });
    await call("vm_health"); // cache the address
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/may have run in the VM\. It was not sent again/);
    expect(agent.requests.filter((q) => q.path === "/ediabas/job")).toHaveLength(1);
  });

  it("does not re-send an EDIABAS job when the agent drops the connection after receiving it", async () => {
    agent.setHandler((req, res) => {
      if (req.url === "/health" || req.url?.startsWith("/hello?")) stubHandler()(req, res);
      else req.socket.destroy(); // the agent died after reading the request
    });
    const { call } = await connect();
    await call("vm_health");
    for (const [tool, path] of [
      ["ediabas_job", "/ediabas/job"],
      ["ediabas_read_faults", "/ediabas/jobs"],
    ] as const) {
      const r = await call(tool, tool === "ediabas_job" ? { ecu: "NVE_65", job: "IDENT" } : { ecus: ["NVE_65"] });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/may have run in the VM\. It was not sent again/);
      expect(agent.requests.filter((q) => q.path === path)).toHaveLength(1);
    }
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
      expect(r.text.split("\n")[1]).toMatch(/^\(1 job not screened: the agent's time limit ran out\. .*Asking again goes on/);
    });

    it("stops as soon as a repeat reads nothing new", async () => {
      answers([2, 2]);
      const { call } = await connect();
      await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(2);
    });

    it("is not repeated for another reason", async () => {
      override("GET /ediabas/describe", () => ({
        status: 200,
        body: { ecu: "BIG", variant: "BIG", jobCount: 1, jobs: [job(0, false)], durationMs: 5, commentsCutOff: "tool_started" },
      }));
      const { call } = await connect();
      const r = await call("ediabas_describe", { ecu: "BIG", fromFile: false });
      expect(toolRequests()).toHaveLength(1);
      expect(r.text).toContain("(1 job not screened: a BMW tool started in the VM during the request.)");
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

describe("the previous-read store", () => {
  const defaultFile = () => join(dir, "Library", "Application Support", "ediabas-bridge", "last-reads.json");
  const historyFile = () => join(dir, "history", "last-reads.json");
  // connect() sets EDIABAS_AGENT_URL, which turns the store off unless EDIABAS_HISTORY_FILE is set.
  const withFile = () => ({ EDIABAS_HISTORY_FILE: historyFile() });
  const KEY = "N62_TUE:STATUS_SYSTEMCHECK_PM_INFO_1";

  it("stores nothing with EDIABAS_AGENT_URL (a dev or replay server) and no EDIABAS_HISTORY_FILE", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ X: 1 }]) }));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1" });
    expect(r.isError).toBeFalsy();
    await expect(readFile(defaultFile(), "utf8")).rejects.toThrow();
    expect(r.text).not.toContain("Not compared");
  });

  it("ediabas_job records a full read of a history job, keyed by the variant", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("D_MOTOR", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ X: 1 }], { variant: "N62_TUE" }) }));
    const { call } = await connect({ now: () => 1_000, env: withFile() });
    const r = await call("ediabas_job", { ecu: "D_MOTOR", job: "STATUS_SYSTEMCHECK_PM_INFO_1" });
    expect(r.isError).toBeFalsy();
    const file = JSON.parse(await readFile(historyFile(), "utf8"));
    expect(file[KEY].current).toEqual({ at: new Date(1_000).toISOString(), session: 1_000, sets: [{ X: 1 }] });
  });

  it("ediabas_job does not record a read trimmed with results", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ X: 1 }]) }));
    const { call } = await connect({ env: withFile() });
    await call("ediabas_job", { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1", results: "X" });
    await expect(readFile(historyFile(), "utf8")).rejects.toThrow();
  });

  it("ediabas_jobs records with EDIABAS_HISTORY_FILE, and an unwritable file only logs", async () => {
    override("POST /ediabas/jobs", jobsResponder());
    const { call, logs } = await connect({ env: { EDIABAS_HISTORY_FILE: "/dev/null/x/last-reads.json" } });
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1" }] });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("1 of 1 ran.");
    expect(logs.some((l) => l.includes("/dev/null/x/last-reads.json"))).toBe(true);
  });
});

describe("the snapshot store", () => {
  const sessionsDir = () => join(dir, "data", "sessions");
  const withDir = () => ({ EDIABAS_DATA_DIR: join(dir, "data") });
  const bodies = () => toolRequests().map((r) => JSON.parse(r.body).items as Record<string, unknown>[]);
  const snapshot = async () => {
    const files = await readdir(sessionsDir());
    expect(files).toHaveLength(1);
    return JSON.parse(await readFile(join(sessionsDir(), files[0]!), "utf8")) as { reads: Record<string, { args: string }> };
  };

  it("read_faults with details records FS_LESEN and each FS_LESEN_DETAIL", async () => {
    override("POST /ediabas/jobs", jobsResponder({ faults: { N62_TUE: [0x2ded, 0x2ef4] } }));
    const { call } = await connect({ now: () => 1_000, env: withDir() });
    const r = await call("ediabas_read_faults", { ecus: ["N62_TUE"], details: true });
    expect(r.isError).toBeFalsy();
    expect(bodies()).toHaveLength(2);
    // The first read of the session is recorded too.
    expect(Object.keys((await snapshot()).reads).sort()).toEqual(["N62_TUE:FS_LESEN", "N62_TUE:FS_LESEN_DETAIL:11757", "N62_TUE:FS_LESEN_DETAIL:12020"]);
  });

  it("ediabas_job records a read, but not a trimmed one or an interface one", async () => {
    const { call } = await connect({ now: () => 1_000, env: withDir() });
    await call("ediabas_job", { ecu: "TMODE", job: "LESE_INTERFACE_TYP" });
    await call("ediabas_job", { ecu: "UTILITY", job: "STATUS_UBATT" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT", results: "X" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect(Object.keys((await snapshot()).reads)).toEqual(["NVE_65:IDENT"]);
  });

  it("an EDIABAS_AGENT_URL server without EDIABAS_DATA_DIR records nothing", async () => {
    const { call } = await connect({ now: () => 1_000 });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await expect(readdir(join(dir, "Library", "Application Support", "ediabas-bridge", "sessions"))).rejects.toThrow();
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

  it("fewer than two usable sessions: says so", async () => {
    await writeSession("2026-12-02T09-00-00Z", [1]);
    const { call } = await connect({ env: withDir() });
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Only one car session is stored/);
  });

  it("a server that stores no sessions says so", async () => {
    const { call } = await connect();
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^This server stores no car sessions/);
    expect(agent.requests).toHaveLength(0);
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

  it("no captures folder (dev server): save is refused, nothing written", async () => {
    const { call } = await connect();
    const r = await call("ediabas_session_report", { save: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\]/);
    expect(agent.requests).toHaveLength(0);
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
    expect((await auditLines())[0]).toMatch(/\tediabas_jobs\tok\t\d+\tecu=NVE_65,D_MOTOR,NVE_65\tjob=IDENT,FS_LESEN,STATUS_X$/);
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
    const fetchSpy = vi.fn<typeof fetch>((...a) => fetch(...a));
    const { call, auditLines } = await connect({ fetch: fetchSpy });
    const r = await call("ediabas_jobs", { jobs: [{ ecu: "NVE_65", job: "IDENT" }, { ecu: "NVE_65", job: "FS_LOESCHEN" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[job_not_allowed\] Refused by the job policy: NVE_65 FS_LOESCHEN/);
    expect(r.text).toMatch(/Nothing was sent to the VM/);
    expect(fetchSpy).not.toHaveBeenCalled();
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
    expect((await auditLines())[0]).toMatch(/\tediabas_read_faults\tok\t\d+\tecu=NVE_65,D_MOTOR\tjob=FS_LESEN$/);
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

  it("names the BMW tool that stopped a batch midway instead of blaming the time limit", async () => {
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
    expect(r.text).toMatch(/D_MOTOR\n  Fault memory: error: \[not_run\] Not run: the agent said: "A BMW tool started during the request \(INPALOAD pid 4312\)/);
    expect(r.text).not.toMatch(/overall time limit/);
  });

  it("shows cable_not_found as a per-ECU error, not as the ECU failing to answer", async () => {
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
    expect(r.text).toMatch(/NVE_65\n  Fault memory: error: \[cable_not_found\] EDIABAS could not initialise the diagnostic interface/);
    expect(r.text).toMatch(/not connected to the VM/);
    expect(r.text).not.toMatch(/ECU did not answer/);
  });

  it("returns isError when the first request fails as a whole (cable in use)", async () => {
    override("POST /ediabas/jobs", () => agentErr(409, "cable_in_use", "x", { processes: [{ name: "INPALOAD", pid: 4312 }] }));
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus: ["NVE_65"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/in use by INPALOAD \(pid 4312\)/);
    expect(toolRequests()).toHaveLength(1);
  });

  it("when the second request fails, prints the first and shows the error for the rest", async () => {
    let n = 0;
    const ok = stubHandler();
    agent.setHandler((req, res) => {
      if (req.url === "/ediabas/jobs" && ++n === 2) {
        res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "cable_in_use", message: "x", details: { processes: [{ name: "WinKFP", pid: 9 }] } } }));
        return;
      }
      ok(req, res);
    });
    const ecus = Array.from({ length: 12 }, (_, i) => `ECU_${i}`);
    const { call } = await connect();
    const r = await call("ediabas_read_faults", { ecus, includeInfoMemory: true });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/ECU_9\n  Fault memory: 2 entries/);
    expect(r.text).toMatch(/ECU_10\n  Fault memory: error: \[cable_in_use\] The diagnostic cable is in use by WinKFP \(pid 9\)/);
    expect(r.text).toMatch(/ECU_11\n  Fault memory: error: [^\n]+\n  Info memory: error: \[cable_in_use\] The diagnostic cable/);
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
      ["vm_health", {}],
      ["vm_list_windows", {}],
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
  const line = "not answering, as expected: fuse F36 pulled for the drain test (expectedSilent in config.local.json)";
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

  it("ediabas_job keeps the error when the agent says the results were not read", async () => {
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT", resultsUnread: true }));
    const { call } = await connect({ expectedSilent: silent });
    const r = await call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("as expected");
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

  it("each run extends the car session; only the last read is snapshotted", async () => {
    const clock = { t: 0 };
    override("POST /ediabas/job", ticking(clock, (i) => ok([{ STAT_TASTE: i < 2 ? 0 : 1, JOB_STATUS: "OKAY" }])));
    const record = vi.spyOn(SnapshotStore.prototype, "record");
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
    const files = await readdir(sessionsDir());
    const snap = JSON.parse(await readFile(join(sessionsDir(), files[0]!), "utf8")) as { reads: Record<string, { sets: unknown[] }> };
    expect(snap.reads["NVE_65:STATUS_TASTE"]!.sets).toEqual([{ STAT_TASTE: 1, JOB_STATUS: "OKAY" }]);
    expect(spawned.length).toBeGreaterThan(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_watch\tok\t\d+\tecu=NVE_65\tjob=STATUS_TASTE$/);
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

describe("ediabas_sweep", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const FA_TEXT = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");
  const modules: ExpectedModules = { always: ["CAS"], byOption: { "672": ["CDC_E65"] } };
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = () => toolRequests().filter((r) => r.path === "/ediabas/job").map((r) => JSON.parse(r.body) as { ecu: string; job: string; timeoutSeconds?: number });
  const faRead: Responder = (r) => ({
    status: 200,
    body: { path: r.query.get("path"), sizeBytes: FA_TEXT.length, modifiedAt: "2026-11-29T14:02:00Z", offset: 0, length: FA_TEXT.length, encoding: "utf-8", truncated: false, grep: null, text: FA_TEXT },
  });
  /** fa.trc, a 12.4 V battery, a fault on CAS, none on CDC_E65; `fsLesen` overrides the FS_LESEN answer. */
  const car = (fsLesen?: (ecu: string) => Reply | null, logs: Responder = faRead) => {
    agent.setHandler(
      stubHandler({
        "GET /logs/read": logs,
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
      }),
    );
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

  it("refuses with config_error without a data folder or an expected list; nothing is sent", async () => {
    car();
    const a = await connect({ now: () => NOW, battery, expectedModules: modules });
    const r = await a.call("ediabas_sweep");
    expect(r.text).toMatch(/^\[config_error\] .*EDIABAS_DATA_DIR/);
    const b = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: [], byOption: {} } });
    const e = await b.call("ediabas_sweep");
    expect(e.text).toMatch(/^\[config_error\] .*expectedModules/);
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

  it("sweeps both modules, records them in the session, and prints the module check", async () => {
    car();
    const { call, auditLines } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job} ${p.timeoutSeconds}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE 10", "CAS FS_LESEN 10", "CDC_E65 FS_LESEN 10"]);
    expect(r.text).toContain("Battery (STAT_UBATT_IBS_WERT): 12.4 V");
    expect(r.text).toContain('CAS: 1 fault (0xA0B4 "Fault currently present")');
    expect(r.text).toContain("CDC_E65: no faults");
    expect(r.text).toContain("Swept 2 of 2 (0 left).");
    expect(r.text).toContain("ediabas_session_report");
    expect(r.text).toContain("fa.trc from NCS Expert, written");
    expect(r.text).toContain("Expected and answering (2): CAS (always), CDC_E65 ($672)");
    expect(r.text).toMatch(/\n\nCar session: /);
    const files = await readdir(join(dataDir(), "sessions"));
    const snap = JSON.parse(await readFile(join(dataDir(), "sessions", files[0]!), "utf8")) as { reads: Record<string, unknown> };
    expect(Object.keys(snap.reads).sort()).toEqual(["CAS:FS_LESEN", "CDC_E65:FS_LESEN", "N62_TUE:STATUS_IBS_MESSWERTE", "NVE_65:IDENT"]);
    const state = JSON.parse(await readFile(join(dataDir(), "sweep.json"), "utf8")) as { sessions: string[]; stopped: { final: boolean } };
    expect(state.sessions).toEqual(["2026-12-02T10:00:00Z"]);
    expect(state.stopped.final).toBe(true);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_sweep\tok\t\d+\tjob=\(sweep\)$/);
  });

  it("after a final stop on job_timeout, a plain call is refused (nothing sent); restart: true starts a new sweep", async () => {
    car((ecu) => (ecu === "CAS" ? agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 }) : null));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_sweep");
    expect(first.isError).toBeFalsy();
    expect(first.text).toMatch(/Stopped: .*job_timeout.*restart: true/);
    expect(jobPosts().filter((p) => p.job === "FS_LESEN").map((p) => p.ecu)).toEqual(["CAS"]);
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
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    expect((await call("ediabas_sweep")).text).toContain("Swept 2 of 2 (0 left).");
    const again = await call("ediabas_sweep");
    expect(again.isError).toBeFalsy();
    expect(jobPosts().filter((p) => p.job === "FS_LESEN")).toHaveLength(4);
  });

  it("refuses a second call while one is still running (nothing sent), and runs again once it has finished", async () => {
    car();
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    // The first sweep's CAS FS_LESEN waits until released: the call is still running.
    const slow: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string" && init.body.includes('"FS_LESEN"') && init.body.includes('"CAS"')) {
        entered();
        await held;
      }
      return fetch(input, init);
    };
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, fetch: slow });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = call("ediabas_sweep");
    await reached;
    const posted = jobPosts().length;
    const second = await call("ediabas_sweep", { restart: true });
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/^\[invalid_arguments\] a sweep call is still running; wait for it to finish, then call again\. Nothing was sent\./);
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

  it("counts the handler's time (the fa.trc read) against the budget", async () => {
    let t = NOW;
    // Reading fa.trc takes 20 s: with a 25 s budget, the next 10 s request would cross it.
    car(undefined, (r) => ((t += 20_000), faRead(r)));
    const { call } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep", { budgetSeconds: 25 });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Stopped: time budget");
    expect(jobPosts()).toHaveLength(1);
    // Not finished, so no module check: the fresh start's note still names the order's source.
    expect(r.text).toMatch(/^fa\.trc from NCS Expert, written [^\n]* option codes \(1 mapped\)\.$/m);
  });

  it("refuses a changed list with invalid_arguments until restart: true", async () => {
    car();
    await mkdir(dataDir(), { recursive: true });
    const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: "x", reason: "time budget", final: false } };
    await writeFile(join(dataDir(), "sweep.json"), JSON.stringify(stored));
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] .*added: CDC_E65.*restart: true/);
    expect(jobPosts()).toHaveLength(1);
    const again = await call("ediabas_sweep", { restart: true });
    expect(again.text).toContain("Swept 2 of 2 (0 left).");
  });
});

describe("ediabas_sweep without fa.trc", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = () => toolRequests().filter((r) => r.path === "/ediabas/job").map((r) => JSON.parse(r.body) as { ecu: string; job: string });
  const noFa: Responder = () => agentErr(404, "file_not_found", "No such file.", null);
  const car = () =>
    agent.setHandler(
      stubHandler({
        "GET /logs/read": noFa,
        "POST /ediabas/job": (r) => {
          const b = r.body as { ecu: string; job: string };
          const sets = b.job === "STATUS_IBS_MESSWERTE" ? [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }] : [{ JOB_STATUS: "OKAY" }];
          return { status: 200, body: jobResult(b.ecu, b.job, sets) };
        },
      }),
    );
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

  it("with no sweep to resume, sweeps the always-list only and says fa.trc is missing", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^No vehicle order \(fa\.trc in the VM could not be read \(file_not_found: [^\n]*\); vehicleOrder\.file is not set\): only "always" modules are expected\. Load the car in NCS Expert, then read again/);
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
    expect(agent.requests.some((q) => q.path.startsWith("/logs/read"))).toBe(true);
  });
});

describe("ediabas_census", () => {
  const dataDir = () => join(dir, "data");
  const withDir = () => ({ EDIABAS_DATA_DIR: dataDir() });
  const NOW = Date.parse("2026-12-02T10:00:00Z");
  const FA_TEXT = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");
  const modules: ExpectedModules = { always: ["CAS", "HKL_65_2"], byOption: { "672": ["CDC_E65"] } };
  const battery = { sweepStopBelowVolts: 11.8 };
  const jobPosts = () => toolRequests().filter((r) => r.path === "/ediabas/job").map((r) => JSON.parse(r.body) as { ecu: string; job: string; timeoutSeconds?: number });
  const faRead: Responder = (r) => ({
    status: 200,
    body: { path: r.query.get("path"), sizeBytes: FA_TEXT.length, modifiedAt: "2026-11-29T14:02:00Z", offset: 0, length: FA_TEXT.length, encoding: "utf-8", truncated: false, grep: null, text: FA_TEXT },
  });
  /** fa.trc, a 12.4 V battery, IDENT answers with `bmwNr` for HKL_65_2; `onJob` runs on every job. */
  const car = (o: { bmwNr?: () => string; onJob?: () => void } = {}) => {
    agent.setHandler(
      stubHandler({
        "GET /logs/read": faRead,
        "POST /ediabas/job": (r) => {
          o.onJob?.();
          const b = r.body as { ecu: string; job: string };
          if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
          if (b.job === "IDENT" && b.ecu === "HKL_65_2") return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: o.bmwNr?.() ?? "7188110", ID_HW_NR: "02", JOB_STATUS: "OKAY" }]) };
          if (b.job === "IDENT") return { status: 200, body: jobResult(b.ecu, b.job, [{ ID_BMW_NR: "6943832", JOB_STATUS: "OKAY" }]) };
          return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
        },
      }),
    );
  };

  it("sends nothing while the car sleeps (no car session)", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    const r = await call("ediabas_census");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\] The census starts only during a car session/);
    expect(jobPosts()).toHaveLength(0);
  });

  it("a two-call census within the budget finishes and stores the record", async () => {
    let t = NOW;
    // Each job takes 6 s: a 20 s budget allows the voltage read and one module.
    car({ onJob: () => void (t += 6000) });
    const { call, auditLines } = await connect({ now: () => t, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_census", { budgetSeconds: 20 });
    expect(first.isError).toBeFalsy();
    expect(first.text).toContain("Stopped: time budget — call ediabas_census again.");
    expect(jobPosts().slice(1).map((p) => `${p.ecu} ${p.job} ${p.timeoutSeconds}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE 10", "CAS IDENT 10"]);
    // A fresh start names where the vehicle order came from; the resumed call does not repeat it.
    expect(first.text).toMatch(/^fa\.trc from NCS Expert, written [^\n]* option codes \(1 mapped\)\.$/m);
    await expect(readdir(join(dataDir(), "census"))).rejects.toThrow();
    const second = await call("ediabas_census", { budgetSeconds: 30 });
    expect(second.isError).toBeFalsy();
    expect(jobPosts().slice(3).map((p) => `${p.ecu} ${p.job}`)).toEqual(["N62_TUE STATUS_IBS_MESSWERTE", "HKL_65_2 IDENT", "CDC_E65 IDENT"]);
    expect(second.text).toContain("Census: 3 of 3 (0 left).");
    expect(second.text).toContain("| HKL_65_2 | 7188110 | 02 |");
    expect(second.text).not.toContain("fa.trc from NCS Expert");
    expect(second.text).toContain("no earlier census stored");
    expect(second.text).toMatch(/\n\nCar session: /);
    const files = await readdir(join(dataDir(), "census"));
    expect(files).toHaveLength(1);
    const rec = JSON.parse(await readFile(join(dataDir(), "census", files[0]!), "utf8")) as Record<string, { fields?: Record<string, string> }>;
    expect(Object.keys(rec).sort()).toEqual(["CAS", "CDC_E65", "HKL_65_2"]);
    expect(rec.HKL_65_2!.fields).toEqual({ ID_BMW_NR: "7188110", ID_HW_NR: "02" });
    expect(second.text).toContain(`Stored: ${join(dataDir(), "census", files[0]!)}`);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_census\tok\t\d+\tjob=\(census\)$/);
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

  it("refuses a second call while one is still running (nothing sent), and runs again once it has finished", async () => {
    car();
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const slow: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string" && init.body.includes('"IDENT"') && init.body.includes('"CAS"')) {
        entered();
        await held;
      }
      return fetch(input, init);
    };
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, fetch: slow });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = call("ediabas_census");
    await reached;
    const posted = jobPosts().length;
    const second = await call("ediabas_census", { restart: true });
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/^\[invalid_arguments\] a census call is still running; wait for it to finish, then call again\. Nothing was sent\./);
    const sweep = await call("ediabas_sweep");
    expect(sweep.text).toMatch(/^\[invalid_arguments\] a census call is still running; wait for it to finish, then call again\. Nothing was sent\./);
    expect(jobPosts()).toHaveLength(posted);
    release();
    const r = await first;
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Census: 3 of 3 (0 left).");
    const third = await call("ediabas_census");
    expect(third.isError).toBeFalsy();
  });

  it("refuses a census call while a sweep is running, naming the sweep; nothing sent", async () => {
    car();
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    // The sweep's CAS FS_LESEN waits until released: the sweep call is still running.
    const slow: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string" && init.body.includes('"FS_LESEN"') && init.body.includes('"CAS"')) {
        entered();
        await held;
      }
      return fetch(input, init);
    };
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules, fetch: slow });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const sweep = call("ediabas_sweep");
    await reached;
    const posted = jobPosts().length;
    const census = await call("ediabas_census");
    expect(census.isError).toBe(true);
    expect(census.text).toMatch(/^\[invalid_arguments\] a sweep call is still running; wait for it to finish, then call again\. Nothing was sent\./);
    expect(jobPosts()).toHaveLength(posted);
    expect(jobPosts().some((p) => p.job === "IDENT" && p.ecu !== "NVE_65")).toBe(false);
    release();
    expect((await sweep).text).toContain("Swept 3 of 3 (0 left).");
    expect((await call("ediabas_census")).text).toContain("Census: 3 of 3 (0 left).");
  });

  it("after a final stop, a plain call is refused (nothing sent) until restart: true", async () => {
    agent.setHandler(
      stubHandler({
        "GET /logs/read": faRead,
        "POST /ediabas/job": (r) => {
          const b = r.body as { ecu: string; job: string };
          if (b.job === "STATUS_IBS_MESSWERTE") return { status: 200, body: jobResult(b.ecu, b.job, [{ STAT_UBATT_IBS_WERT: 12.4, JOB_STATUS: "OKAY" }]) };
          if (b.ecu === "CAS") return agentErr(504, "job_timeout", "timed out", { timeoutSeconds: 10 });
          return { status: 200, body: jobResult(b.ecu, b.job, [{ JOB_STATUS: "OKAY" }]) };
        },
      }),
    );
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: modules });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const first = await call("ediabas_census");
    expect(first.text).toMatch(/Stopped: .*job_timeout.*final: the census must be restarted \(restart: true\)/s);
    const before = jobPosts().length;
    const second = await call("ediabas_census");
    expect(second.text).toMatch(/^\[invalid_arguments\] The last census stopped for good at .*call ediabas_census with restart: true once the cause is dealt with\. Nothing was sent\./s);
    expect(jobPosts()).toHaveLength(before);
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

  it("with no data folder it says there is nothing to show", async () => {
    const { call } = await connect();
    const r = await call("ediabas_trend");
    expect(r.text).toMatch(/stores no car sessions/);
    expect(agent.requests).toHaveLength(0);
  });
});

describe("ediabas_module_check", () => {
  const FA = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");
  const dataDir = () => join(dir, "data");
  const modules: ExpectedModules = { always: ["CAS"], byOption: { "672": ["CDC_E65"] } };
  const withFa = () =>
    agent.setHandler(
      stubHandler({
        "GET /logs/read": (r) => ({
          status: 200,
          body: { path: r.query.get("path"), sizeBytes: FA.length, modifiedAt: "2026-11-29T14:02:00Z", offset: 0, length: FA.length, encoding: "utf-8", truncated: false, grep: null, text: FA },
        }),
      }),
    );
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

  it("ignores a finished sweep when a newer car session is stored, and says what it checked", async () => {
    withFa();
    await session("2026-11-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z"], { reason: "done", final: true });
    await session("2026-12-01T09:00:00Z", "CDC_E65");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check");
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-12-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CDC_E65 ($672)");
    expect(r.text).toContain("Expected, not read in this session (1): CAS (always)");
  });

  it("uses a sweep that is not finished, with its sessions on the Checked line", async () => {
    withFa();
    await session("2026-11-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z"], { reason: "time budget", final: false });
    await session("2026-12-01T09:00:00Z", "CDC_E65");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check");
    expect(r.text.split("\n")[0]).toBe(`Checked: sweep started ${local("2026-11-01T09:00:00Z")} (sessions ${local("2026-11-01T09:00:00Z")})`);
    expect(r.text).toContain("Expected and answering (1): CAS (always)");
  });

  it("uses a finished sweep whose newest session is the newest stored", async () => {
    withFa();
    await session("2026-11-01T09:00:00Z", "CDC_E65");
    await session("2026-12-01T09:00:00Z", "CAS");
    await sweep(["2026-11-01T09:00:00Z", "2026-12-01T09:00:00Z"], { reason: "done", final: true });
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check");
    expect(r.text.split("\n")[0]).toBe(`Checked: sweep started ${local("2026-11-01T09:00:00Z")} (sessions ${local("2026-11-01T09:00:00Z")}, ${local("2026-12-01T09:00:00Z")})`);
    expect(r.text).toContain("Expected and answering (2): CAS (always), CDC_E65 ($672)");
  });

  it("treats a blank session as not given", async () => {
    withFa();
    await session("2026-12-01T09:00:00Z", "CAS");
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check", { session: "   " });
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-12-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CAS (always)");
  });

  it("with session, checks that session and not the sweep", async () => {
    withFa();
    await session("2026-11-01T09:00:00Z", "CDC_E65");
    await sweep(["2026-12-01T09:00:00Z"], { reason: "time budget", final: false });
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: dataDir() }, expectedModules: modules });
    const r = await call("ediabas_module_check", { session: " 2026-11-01T09:00:00Z " });
    expect(r.text.split("\n")[0]).toBe(`Checked: car session ${local("2026-11-01T09:00:00Z")}`);
    expect(r.text).toContain("Expected and answering (1): CDC_E65 ($672)");
  });

  it("reads fa.trc through /logs/read and nothing else", async () => {
    const FA_TEXT = readFileSync(new URL("./data/fa.trc", import.meta.url), "utf8");
    agent.setHandler(
      stubHandler({
        "GET /logs/read": (r) => ({
          status: 200,
          body: { path: r.query.get("path"), sizeBytes: FA_TEXT.length, modifiedAt: "2026-11-29T14:02:00Z", offset: 0, length: FA_TEXT.length, encoding: "utf-8", truncated: false, grep: null, text: FA_TEXT },
        }),
      }),
    );
    const { call, auditLines } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") }, expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } } });
    const r = await call("ediabas_module_check");
    expect(r.isError).toBeFalsy();
    expect(r.text.split("\n")[0]).toBe("Checked: no stored car session");
    expect(r.text).toContain("fa.trc from NCS Expert, written");
    expect(r.text).toContain("Expected, not read in this session (2): CAS (always), CDC_E65 ($672)");
    expect(toolRequests().map((q) => q.path.split("?")[0])).toEqual(["/logs/read"]);
    expect(agent.requests.filter((q) => q.path === "/health")).toHaveLength(0);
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
  const car = (latching: string[], o: Record<string, Responder> = {}) => agent.setHandler(stubHandler({ "GET /ediabas/describe-file": fileJobs(latching), ...o }));
  const sends = () => agent.requests.filter((q) => q.path === "/ediabas/job" || q.path === "/ediabas/jobs");
  const preflightReads = () => agent.requests.filter((q) => q.path.startsWith("/ediabas/describe-file?"));

  it("jobs: one would-latch item refuses the batch", async () => {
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
    expect(r.text).toContain("latch until restart");
    expect(sends()).toHaveLength(0);
    expect((await auditLines()).at(-1)).toMatch(/\tediabas_jobs\tjob_would_latch\t/);
  });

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

  it("vehicle_status: warn mode prints the warning first and reads", async () => {
    car(["NVE_65:STATUS_BORDNETZSPANNUNG"]);
    const { call } = await connect({ voltageSources: NVE_VOLTAGE, preflight: "warn" });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^WARNING: pre-flight: NVE_65 STATUS_BORDNETZSPANNUNG sends \$31 30/);
    expect(r.text).toContain("Voltage (NVE_65 STATUS_BORDNETZSPANNUNG): job status OKAY");
    expect(sends()).toHaveLength(1);
  });

  it("saves verdicts in <dataDir>/preflight-cache.json under the agent's version and telegrams hash", async () => {
    car([]);
    const { call } = await connect({ env: { EDIABAS_DATA_DIR: join(dir, "data") } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const cache = JSON.parse(await readFile(join(dir, "data", "preflight-cache.json"), "utf8")) as { stamp: string; entries: Record<string, { verdict: string }> };
    expect(cache.entries["NVE_65:IDENT"]!.verdict).toBe("clear");
    expect(cache.stamp).toContain("0.1.0");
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

  const both = (describe: Responder, job: Responder) => agent.setHandler(stubHandler({ "GET /ediabas/describe-file": describe, "POST /ediabas/job": job }));

  it("ediabas_job prints the SGBD's meaning beside the value", async () => {
    both(describeFile, run([{ STAT_MODE: 1, JOB_STATUS: "OKAY" }]));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE" });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("STAT_MODE=1 (= an; SGBD)");
    const raw = await call("ediabas_job", { ecu: "NVE_65", job: "STATUS_TASTE", raw: true });
    expect(raw.text).not.toContain("SGBD)");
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
