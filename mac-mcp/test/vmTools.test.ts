// The tool tests that hold only for the VM backend, on the agent's HTTP stub: the vm_* tools, the
// HTTP transport (discovery, the token, a dropped connection), the VM's wording of an error and of
// its health, the VM's fa.trc as the vehicle order, describe's fromFile and table, and a dev
// agent URL turning the stores off. Every other tool test is in tools.test.ts, on the stub
// engine, and so is the engine's form of each test here whose behaviour both backends share.
// These go with the VM backend (plan 11, task 4).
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
import { localTime } from "../src/formatCommon.js";
import { PolicyGuard } from "../src/policy.js";
import type { ExecFileFn } from "../src/vmAddress.js";
import { AGENT_TOKEN, LOOPBACK_BRIDGE, healthBody, startFakeAgent, type FakeAgent } from "./fixtures.js";
import { stubHandler } from "./stubAgent.js";
import { agentErr, jobResult, phase2Health, sendingCode, type Reply, type Responder } from "./stubEngine.js";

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
    expect(r.text).toMatch(/Job policy: agent version 8; Mac version 8 \(sha256 [0-9a-f]{12}\)\./);
    expect(r.text).not.toMatch(/WARNING: the agent's job policy/);
    expect(r.text).toMatch(/Job policy: .*\nPolicy revision: 2026-12-12: /);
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
    expect(r.text).toMatch(/WARNING: the agent's job policy \(version 2\) differs from this Mac's \(version 8\)/);
    expect(r.text).toMatch(/Update line/);
  });

  it("warns about an agent still on policy version 1 (no description-screen ignore list)", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody({ policyVersion: 1, capabilities: ["ediabas"] }) }));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.text).toMatch(/WARNING: the agent's job policy \(version 1\) differs from this Mac's \(version 8\)/);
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

describe("ediabas_describe", () => {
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

  it("runs the job when the agent reports no policy hash, or the same one", async () => {
    const { call } = await connect();
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
    const same = PolicyGuard.load().sha256!;
    override("GET /health", () => ({ status: 200, body: phase2Health({ policySha256: same }) }));
    expect((await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" })).isError).toBeFalsy();
  });
});

describe("ediabas_job", () => {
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

describe("the previous-read store", () => {
  const defaultFile = () => join(dir, "Library", "Application Support", "ediabas-bridge", "last-reads.json");
  // connect() sets EDIABAS_AGENT_URL, which turns the store off unless EDIABAS_HISTORY_FILE is set.
  it("stores nothing with EDIABAS_AGENT_URL (a dev or replay server) and no EDIABAS_HISTORY_FILE", async () => {
    override("POST /ediabas/job", () => ({ status: 200, body: jobResult("N62_TUE", "STATUS_SYSTEMCHECK_PM_INFO_1", [{ X: 1 }]) }));
    const { call } = await connect();
    const r = await call("ediabas_job", { ecu: "N62_TUE", job: "STATUS_SYSTEMCHECK_PM_INFO_1" });
    expect(r.isError).toBeFalsy();
    await expect(readFile(defaultFile(), "utf8")).rejects.toThrow();
    expect(r.text).not.toContain("Not compared");
  });
});

describe("the snapshot store", () => {
  const sessionsDir = () => join(dir, "data", "sessions");

  it("an EDIABAS_AGENT_URL server without EDIABAS_DATA_DIR records nothing", async () => {
    const { call } = await connect({ now: () => 1_000 });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    await expect(readdir(sessionsDir())).rejects.toThrow();
    await expect(readdir(join(dir, "Library", "Application Support", "ediabas-bridge", "sessions"))).rejects.toThrow();
  });
});

describe("ediabas_changes", () => {

  it("a server that stores no sessions says so", async () => {
    const { call } = await connect();
    const r = await call("ediabas_changes");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^This server stores no car sessions/);
    expect(agent.requests).toHaveLength(0);
  });
});

describe("ediabas_session_report", () => {

  it("no captures folder (dev server): save is refused, nothing written", async () => {
    const { call } = await connect();
    const r = await call("ediabas_session_report", { save: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[invalid_arguments\]/);
    expect(agent.requests).toHaveLength(0);
  });
});

describe("ediabas_read_faults", () => {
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
});

describe("expectedSilent modules", () => {
  const silent = [{ ecu: "PGS_65_2", reason: "fuse F36 pulled for the drain test" }];

  it("ediabas_job keeps the error when the agent says the results were not read", async () => {
    override("POST /ediabas/job", () => agentErr(502, "ediabas_error", "x", { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT", resultsUnread: true }));
    const { call } = await connect({ expectedSilent: silent });
    const r = await call("ediabas_job", { ecu: "PGS_65_2", job: "FS_LESEN" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("as expected");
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
    // PE-R23: the stored sweep's order came from the same source (the VM's fa.trc), so its list is compared.
    const stored = { startedAt: new Date(NOW - 3_600_000).toISOString(), list: [{ ecu: "CAS", why: ["always"] }], sessions: [], done: {}, previousSilent: [], stopped: { at: "x", reason: "time budget", final: false }, orderSource: "vm" };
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

  it("with no sweep to resume, sweeps the always-list only and says fa.trc is missing", async () => {
    car();
    const { call } = await connect({ now: () => NOW, battery, env: withDir(), expectedModules: { always: ["CAS"], byOption: { "672": ["CDC_E65"] } } });
    await call("ediabas_job", { ecu: "NVE_65", job: "IDENT" });
    const r = await call("ediabas_sweep");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^No vehicle order \(fa\.trc in the VM could not be read \(file_not_found: [^\n]*\); vehicleOrder\.ecu is not set; vehicleOrder\.file is not set\): only "always" modules are expected\. Load the car in NCS Expert, then read again/);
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
});

describe("ediabas_trend", () => {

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

  it("vehicle_status: warn mode prints the warning first and reads", async () => {
    car(["NVE_65:STATUS_BORDNETZSPANNUNG"]);
    const { call } = await connect({ voltageSources: NVE_VOLTAGE, preflight: "warn" });
    const r = await call("ediabas_vehicle_status");
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^WARNING: pre-flight: NVE_65 STATUS_BORDNETZSPANNUNG sends \$31 30/);
    expect(r.text).toContain("Voltage (NVE_65 STATUS_BORDNETZSPANNUNG): job status OKAY");
    expect(sends()).toHaveLength(1);
  });
});

