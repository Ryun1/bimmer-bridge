// The MCP server as createAppServer builds it, on the stub engine (stubEngine.ts): what it says
// about itself, its tools' annotations, the audit log and where it writes. Every answer is synthetic.
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppServer, NATIVE_INSTRUCTIONS, SERVER_VERSION } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { startStubEngine, type StubEngine } from "./stubEngine.js";

/** The version a release sets, so a version bump never needs this test changed. */
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

let dir: string;
let engine: StubEngine;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ediabas-server-"));
  engine = startStubEngine({}, {}, { ecuFolder: join(dir, "ecu"), stateDir: join(dir, "state") });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function connect(env: Record<string, string> = {}) {
  const auditPath = join(dir, "logs", "audit.log");
  const { config } = loadConfig({ EDIABAS_AUDIT_LOG: auditPath, ...env }, dir);
  const logs: string[] = [];
  const server = createAppServer(config, {
    log: (m) => logs.push(m),
    spawnEdiabasd: engine.spawn,
    // Hermetic: no test depends on this checkout's engine-pin.json.
    enginePin: () => ({ ok: true, pinned: null }),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  return { client, logs, auditPath };
}

describe("MCP server", () => {
  it("identifies itself with instructions", async () => {
    const { client } = await connect();
    expect(client.getServerVersion()).toEqual({ name: "bimmer-bridge", version: SERVER_VERSION });
    expect(SERVER_VERSION).toBe(PACKAGE_VERSION);
    const instr = client.getInstructions() ?? "";
    expect(instr).toBe(NATIVE_INSTRUCTIONS);
    // NATIVE_INSTRUCTIONS is 247 words today (the car log line added 26); this bound keeps it short.
    expect(instr.split(/\s+/).length).toBeLessThanOrEqual(260);
    for (const tool of ["bridge_health", "bridge_logs_list", "bridge_logs_read", "ediabas_list_ecus", "ediabas_describe", "ediabas_read_faults", "ediabas_job", "ediabas_jobs", "ediabas_vehicle_status"]) {
      expect(instr).toContain(tool);
    }
    // Evals showed the health check batched with ediabas_* calls; it is a gate, not an ordering hint.
    expect(instr).toMatch(/bridge_health first and on its own; read its answer before any other tool/);
    expect(instr).toMatch(/Errors start with a code in brackets/);
    expect(instr).toContain("[ediabas_request_lost]");
    expect(instr).toMatch(/Never retry a refusal \(\[job_not_allowed\], \[job_needs_review\], \[job_would_latch\], \[frame_refused\]\)/);
    expect(instr).toMatch(/never guess names/);
    expect(instr).toMatch(/read-only/i);
    expect(instr).toMatch(/cannot clear faults, code or flash/i);
    expect(instr).toMatch(/rather than retrying|instead of retrying|do not retry/i);
    expect(instr).not.toMatch(/vm_|the VM/);
    expect(instr).toContain("car_log_add records what the user did to the car (a fuse out or in, locked, a drive); it writes a file on this Mac and sends nothing.");
  });

  it("lists the tools with read-only annotations, titles and descriptions", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(24);
    // The tools that send jobs to the car; ediabas_describe reads the SGBD file or the engine's describe, never the car.
    const sendsJobs = ["ediabas_census", "ediabas_drain_read", "ediabas_job", "ediabas_jobs", "ediabas_read_faults", "ediabas_sweep", "ediabas_vehicle_status", "ediabas_watch"];
    // The tools that write the Mac's car log file (nothing sent to the car): not read-only, not idempotent.
    const writesCarLog = ["car_log_add", "car_log_remove"];
    for (const t of tools) {
      expect(t.name).not.toMatch(/^vm_/);
      expect(t.title).toBeTruthy();
      expect(t.description && t.description.length).toBeGreaterThan(40);
      expect(t.annotations, t.name).toMatchObject({
        readOnlyHint: !writesCarLog.includes(t.name),
        destructiveHint: false,
        idempotentHint: !sendsJobs.includes(t.name) && !writesCarLog.includes(t.name),
        openWorldHint: false,
      });
      expect(t.inputSchema.type).toBe("object");
      if (["bridge_health", "ediabas_vehicle_status"].includes(t.name)) {
        expect(Object.keys(t.inputSchema.properties ?? {})).toEqual([]);
      }
    }
  });

  // Moved from vmTools.test.ts ("tool list"), on the engine: the tool names and each tool's arguments.
  it("has exactly these tools, with these arguments (docs/tools.md is held to the server in toolsDoc.test.ts)", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "bridge_health",
        "bridge_logs_list",
        "bridge_logs_read",
        "car_log_add",
        "car_log_list",
        "car_log_remove",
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
      ].sort(),
    );
    const props = (name: string) => Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties ?? {}).sort();
    expect(props("ediabas_job")).toEqual(["args", "ecu", "job", "raw", "results", "timeoutSeconds"]);
    expect(props("ediabas_read_faults")).toEqual(["details", "ecus", "includeInfoMemory"]);
    expect(props("ediabas_jobs")).toEqual(["jobs", "raw", "timeoutSeconds"]);
    expect(props("ediabas_describe")).toEqual(["ecu", "filter", "fromFile", "job", "namesOnly", "table"]);
    expect(props("bridge_logs_read")).toEqual(["grep", "length", "offset", "path", "tailBytes"]);
    expect(props("ediabas_sweep")).toEqual(["budgetSeconds", "census", "details", "includeInfoMemory", "restart"]);
    expect(props("ediabas_census")).toEqual(["budgetSeconds", "restart"]);
    expect(props("ediabas_drain_read")).toEqual(["budgetSeconds", "ecus"]);
    expect(props("ediabas_fault_history")).toEqual(["code", "ecu", "includeInfoMemory"]);
    expect(props("ediabas_module_check")).toEqual(["session"]);
    expect(props("ediabas_trend")).toEqual(["last", "save"]);
    expect(props("car_log_add")).toEqual(["at", "item", "kind", "modules", "note"]);
    expect(props("car_log_list")).toEqual(["last", "since"]);
    expect(props("car_log_remove")).toEqual(["id"]);
  });

  it("bridge_health returns the engine's health text", async () => {
    const { client } = await connect();
    const r = (await client.callTool({ name: "bridge_health", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBeFalsy();
    expect(r.content.map((c) => c.text).join("\n")).toMatch(/^MCP server .*; backend: native$/m);
  });

  it("writes one audit line per tool call", async () => {
    const { client, auditPath } = await connect();
    await client.callTool({ name: "bridge_health", arguments: {} });
    await client.callTool({ name: "ediabas_list_ecus", arguments: {} });
    const lines = (await readFile(auditPath, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\tbridge_health\tok\t\d+$/);
    expect(lines[1]).toMatch(/\tediabas_list_ecus\tok\t\d+/);
  });

  it("does not fail the call when the audit log cannot be written", async () => {
    const { client, logs } = await connect({ EDIABAS_AUDIT_LOG: "/dev/null/cannot/audit.log" });
    const r = await client.callTool({ name: "bridge_health", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(logs.some((l) => /audit/i.test(l))).toBe(true);
  });

  it("writes nothing to stdout during tool calls or logging", async () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const consoleLog = vi.spyOn(console, "log");
    const { client } = await connect({ EDIABAS_AUDIT_LOG: "/dev/null/x/audit.log" });
    await client.callTool({ name: "bridge_health", arguments: {} });
    await client.callTool({ name: "ediabas_list_ecus", arguments: {} });
    await client.callTool({ name: "ediabas_job", arguments: { ecu: "NVE_65", job: "FS_LOESCHEN" } });
    expect(stdout).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();
  });
});

describe("default stderr logger", () => {
  it("writes to stderr, never stdout", async () => {
    const { stderrLog } = await import("../src/server.js");
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    stderrLog("hello");
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("hello"));
  });
});
