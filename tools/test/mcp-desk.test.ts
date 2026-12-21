// mcp-desk: a list of tool calls through an MCP server, on a replay build only (plan 5, task 18).
// The server here is a stub on the SDK's low-level Server (as in mcp-call.test.ts: a tool that
// throws there reaches the client as a thrown call, which McpServer would turn into an error
// result), linked in memory: no process, no engine, no device. Health texts are synthetic, made
// by the MCP server's own formatter where they stand for its health.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatBridgeHealth, REPLAY_WARNING } from "../../mac-mcp/src/format.ts";
import type { NativeHealth } from "../../mac-mcp/src/nativeClient.ts";
import { isReplayHealth, runCalls } from "../mcp-desk-lib.ts";
import { main } from "../mcp-desk.ts";

/** bridge_health's whole text for an engine whose cable is `state`, from the server's formatter. */
function serverHealth(state: "replay" | "free"): string {
  const sha = "c".repeat(64);
  const tsha = "AbCdEf0123456789".repeat(4);
  const h: NativeHealth = {
    engine: "ediabasd-zig",
    version: "0.14.0",
    kline: "0.1.0",
    ecuPath: "/t/Ecu",
    cable: { state, port: state === "replay" ? "/t/recording.json" : "/dev/cu.usbserial-X", latency: "1ms", holders: [] },
    policyVersion: 5,
    policySha256: sha,
    gate: { ruleVersion: 2, list: tsha.slice(0, 12).toLowerCase(), matches: true },
    latch: null,
  };
  return formatBridgeHealth(h, 5, { version: "0.14.0", startedAt: new Date(2026, 11, 5, 9, 0, 0) }, sha, tsha);
}
const REPLAY = serverHealth("replay");
const CAR = serverHealth("free");

interface StubOpts {
  health: string;
  noHealth?: boolean;
  /** This tool throws: the server answers a JSON-RPC error and the client's callTool throws. */
  throwsOn?: string;
  /** This tool answers an error result. */
  errorOn?: string;
}

/** A stub server with bridge_health and two tools that record their calls, in order. */
async function stub(o: StubOpts) {
  const log: { tool: string; args: unknown }[] = [];
  const server = new Server({ name: "stub", version: "0.0.0" }, { capabilities: { tools: {} } });
  const tools = [...(o.noHealth ? [] : ["bridge_health"]), "ediabas_vehicle_status", "ediabas_read_faults"];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((name) => ({ name, inputSchema: { type: "object" as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    log.push({ tool: name, args: req.params.arguments ?? {} });
    if (name === "bridge_health") return { content: [{ type: "text", text: o.health }], ...(o.errorOn === name ? { isError: true } : {}) };
    if (o.throwsOn === name) throw new Error("the stub broke");
    return { content: [{ type: "text", text: `${name} answer` }], ...(o.errorOn === name ? { isError: true } : {}) };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  return { client, log };
}

const CALLS = [
  { tool: "ediabas_vehicle_status", args: {} },
  { tool: "ediabas_read_faults", args: { ecus: ["SYNTH_A"] } },
  { tool: "ediabas_read_faults", args: { ecus: ["SYNTH_B"] } },
];

describe("runCalls", () => {
  it("calls nothing after bridge_health unless it shows the replay warning", async () => {
    const { client, log } = await stub({ health: CAR });
    const records = await runCalls(client, CALLS);
    expect(log.map((c) => c.tool)).toEqual(["bridge_health"]);
    expect(records[0]).toEqual({ tool: "bridge_health", text: CAR, isError: false });
    expect(records.slice(1).map((r) => [r.tool, r.text, typeof r.skipped])).toEqual(CALLS.map((c) => [c.tool, null, "string"]));
  });

  it("runs the calls in order, once each, and records each text and isError", async () => {
    const { client, log } = await stub({ health: REPLAY, errorOn: "ediabas_vehicle_status" });
    const records = await runCalls(client, CALLS);
    expect(log).toEqual([{ tool: "bridge_health", args: {} }, ...CALLS]);
    expect(records).toEqual([
      { tool: "bridge_health", text: REPLAY, isError: false },
      { tool: "ediabas_vehicle_status", text: "ediabas_vehicle_status answer", isError: true },
      { tool: "ediabas_read_faults", text: "ediabas_read_faults answer", isError: false },
      { tool: "ediabas_read_faults", text: "ediabas_read_faults answer", isError: false },
    ]);
  });

  it("a call that throws stops the rest, which are recorded as skipped", async () => {
    const { client, log } = await stub({ health: REPLAY, throwsOn: "ediabas_read_faults" });
    const records = await runCalls(client, CALLS);
    expect(log.map((c) => c.tool)).toEqual(["bridge_health", "ediabas_vehicle_status", "ediabas_read_faults"]);
    expect(records).toHaveLength(4);
    expect(records[2]).toMatchObject({ tool: "ediabas_read_faults", text: null, isError: true });
    expect(records[2]!.skipped).toBeUndefined();
    expect(records[2]!.error).toEqual(expect.any(String));
    expect(records[3]).toMatchObject({ tool: "ediabas_read_faults", text: null, skipped: expect.stringContaining("ediabas_read_faults") });
  });

  it("a bridge_health error result stops the run even when it shows the replay warning", async () => {
    const { client, log } = await stub({ health: REPLAY, errorOn: "bridge_health" });
    const records = await runCalls(client, CALLS);
    expect(log.map((c) => c.tool)).toEqual(["bridge_health"]);
    expect(records[0]).toEqual({ tool: "bridge_health", text: REPLAY, isError: true });
    expect(records.slice(1).map((r) => r.skipped)).toEqual(CALLS.map(() => "bridge_health answered an error"));
  });

  it("a server with no bridge_health is refused before any call", async () => {
    const { client, log } = await stub({ health: REPLAY, noHealth: true });
    await expect(runCalls(client, CALLS)).rejects.toThrow(/bridge_health/);
    expect(log).toEqual([]);
  });
});

describe("isReplayHealth", () => {
  it("isReplayHealth needs the warning at the start of a line", () => {
    expect(isReplayHealth(REPLAY)).toBe(true);
    expect(isReplayHealth(CAR)).toBe(false);
    expect(isReplayHealth(`Engine: x 1, libkline 1\n${REPLAY_WARNING}: its cable is a recording`)).toBe(true);
    // The words inside another line (an engine's own field, a path, a holder) do not count.
    expect(isReplayHealth(`Ecu folder: /t/${REPLAY_WARNING}`)).toBe(false);
    expect(isReplayHealth(`Engine: ${REPLAY_WARNING} 1, libkline 1`)).toBe(false);
    expect(isReplayHealth(`WARNING: screen (pid 1, ${REPLAY_WARNING}) has the cable open.`)).toBe(false);
    expect(isReplayHealth(`  ${REPLAY_WARNING}`)).toBe(false);
    expect(isReplayHealth("")).toBe(false);
  });
});

describe("mcp-desk.ts", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mcp-desk-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** The environment a desk run needs before it starts the server (values are never used: connect is the stub). */
  const DESK_ENV = {
    EDIABAS_BACKEND: "native",
    EDIABASD_PATH: "/t/replay-build",
    EDIABAS_AUDIT_LOG: "/t/mcp-audit.log",
    XDG_CONFIG_HOME: "/t/config",
    XDG_STATE_HOME: "/t/state",
  };

  async function run(health: string, argv?: string[], env: Record<string, string | undefined> = DESK_ENV, opts: Partial<StubOpts> = {}) {
    const s = await stub({ health, ...opts });
    let connected = false;
    const callsFile = join(root, "calls.json");
    writeFileSync(callsFile, JSON.stringify(CALLS));
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv ?? ["--calls", callsFile, "--out", join(root, "out")], {
      connect: async () => {
        connected = true;
        return { client: s.client, close: () => s.client.close() };
      },
      env,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    return { code, out: out.join(""), err: err.join(""), log: s.log, connected };
  }

  it("writes bridge_health's text and one file per call, exit 0", async () => {
    const r = await run(REPLAY);
    expect(r.code).toBe(0);
    expect(readdirSync(join(root, "out")).sort()).toEqual(["00-bridge_health.txt", "01-ediabas_vehicle_status.txt", "02-ediabas_read_faults.txt", "03-ediabas_read_faults.txt"]);
    expect(readFileSync(join(root, "out", "00-bridge_health.txt"), "utf8")).toBe(REPLAY);
    expect(readFileSync(join(root, "out", "02-ediabas_read_faults.txt"), "utf8")).toBe("ediabas_read_faults answer");
  });

  it("exit 3 and only bridge_health called when it is not a replay build; exit 2 for an --out that exists", async () => {
    const r = await run(CAR);
    expect(r.code).toBe(3);
    expect(r.log.map((c) => c.tool)).toEqual(["bridge_health"]);
    expect(readFileSync(join(root, "out", "01-ediabas_vehicle_status.txt"), "utf8")).toMatch(/^\(skipped: bridge_health did not show the replay warning/);
    const again = await run(REPLAY);
    expect(again.code).toBe(2);
    expect(again.log).toEqual([]);
  });

  it("exit 1 after a call throws: its file says no result, the rest say skipped", async () => {
    const r = await run(REPLAY, undefined, DESK_ENV, { throwsOn: "ediabas_read_faults" });
    expect(r.code).toBe(1);
    expect(r.log.map((c) => c.tool)).toEqual(["bridge_health", "ediabas_vehicle_status", "ediabas_read_faults"]);
    expect(readFileSync(join(root, "out", "01-ediabas_vehicle_status.txt"), "utf8")).toBe("ediabas_vehicle_status answer");
    expect(readFileSync(join(root, "out", "02-ediabas_read_faults.txt"), "utf8")).toMatch(/^\(no result: .+\)\n$/);
    expect(readFileSync(join(root, "out", "03-ediabas_read_faults.txt"), "utf8")).toMatch(/^\(skipped: call 2 \(ediabas_read_faults\) gave no result: .+\)\n$/);
    expect(r.out).toMatch(/02-ediabas_read_faults\.txt: gave no result: /);
    expect(r.out).toMatch(/03-ediabas_read_faults\.txt: skipped: /);
  });

  it("exit 2 before the server starts when the desk environment is incomplete, naming what is missing", async () => {
    for (const key of Object.keys(DESK_ENV)) {
      const r = await run(REPLAY, undefined, { ...DESK_ENV, [key]: key === "EDIABAS_BACKEND" ? undefined : "" });
      expect(r.code, key).toBe(2);
      expect(r.connected, key).toBe(false);
      expect(r.err, key).toContain(key);
      expect(r.log, key).toEqual([]);
    }
    const vm = await run(REPLAY, undefined, { ...DESK_ENV, EDIABAS_BACKEND: "vm" });
    expect(vm.code).toBe(2);
    expect(vm.err).toContain("EDIABAS_BACKEND");
    const two = await run(REPLAY, undefined, { EDIABAS_BACKEND: "native", EDIABASD_PATH: "/t/r", XDG_CONFIG_HOME: "/t/c", XDG_STATE_HOME: "/t/s" });
    expect(two.code).toBe(2);
    expect(two.err).toContain("EDIABAS_AUDIT_LOG");
    // EDIABAS_DATA_DIR is not required: step 5 runs once without it on purpose.
    expect(DESK_ENV).not.toHaveProperty("EDIABAS_DATA_DIR");
  });
});
