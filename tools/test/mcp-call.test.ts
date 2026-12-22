// mcp-call: one tool call through an MCP server, after a bridge_health with no warning (trip E,
// task 3). The server here is a stub on the SDK's low-level Server, linked in memory (ruling
// P6-F4): no process, no engine, no device. Health texts are synthetic (ruling P6-F19).
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobResult } from "../../server/src/apiTypes.ts";
import { formatBridgeHealth } from "../../server/src/format.ts";
import { formatFaultReport, formatVehicle, type FaultReport } from "../../server/src/formatEdiabas.ts";
import type { NativeHealth } from "../../server/src/nativeClient.ts";
import { CALL_TIMEOUT_MS, CallFailedError, callOnce, failedItems, serverParams } from "../mcp-call-lib.ts";
import { main, parseArgs } from "../mcp-call.ts";

const REPLAY_WARNING = "WARNING: this engine is a replay build";

/**
 * bridge_health's whole text for an engine named `engine`, made by the MCP server's own
 * formatter (server/src/format.ts, formatBridgeHealth): a change of the server's `Engine:` line
 * fails a test here, not at the car. Synthetic values; no WARNING line.
 */
function serverHealth(engine: string): string {
  const sha = "c".repeat(64);
  const tsha = "AbCdEf0123456789".repeat(4);
  const h: NativeHealth = {
    engine,
    version: "0.14.0",
    kline: "0.1.0",
    ecuPath: "/t/Ecu",
    cable: { state: "free", port: "/dev/cu.usbserial-X", latency: "1ms", holders: [] },
    policyVersion: 5,
    policySha256: sha,
    gate: { ruleVersion: 2, list: tsha.slice(0, 12).toLowerCase(), matches: true },
    latch: null,
  };
  return formatBridgeHealth(h, 5, { version: "0.14.0", startedAt: new Date(2026, 11, 5, 9, 0, 0) }, sha, tsha);
}
/** The server's Engine line for the Zig engine, as bridge_health prints it. */
const ENGINE = serverHealth("ediabasd-zig")
  .split("\n")
  .find((l) => l.startsWith("Engine: "))!;
const ZIG = { engine: "ediabasd-zig" } as const;

/**
 * ediabas_read_faults' text for these items, made by the MCP server's own formatter
 * (server/src/formatEdiabas.ts, formatFaultReport): a change of the server's item-error line
 * fails a test here, not at the car. Synthetic values.
 */
function faultText(faults: FaultReport["faults"]): string {
  return formatFaultReport([{ ecu: "NVE_65", faults }], false);
}
const readOk = (sets: Record<string, unknown>[]): FaultReport["faults"] => ({
  ok: true,
  error: null,
  result: { ecu: "NVE_65", job: "FS_LESEN", variant: "NVE_65", jobStatus: "OKAY", systemResults: null, sets, durationMs: 1 } as JobResult,
});
const NO_ANSWER: FaultReport["faults"] = {
  ok: false,
  result: null,
  error: { code: "ediabas_error", message: "EDIABAS job failed", details: { errorCode: 19, errorText: "IFH-0009: NO RESPONSE FROM CONTROLUNIT" } },
};
// ediabas_vehicle_status's answer as the server writes it (formatVehicle): one reading per line,
// not indented. `items` in the order it reads them; synthetic values.
type VehicleItem = Parameters<typeof formatVehicle>[0]["items"][number];
const reading = (ecu: string, job: string, sets: Record<string, unknown>[]): VehicleItem => ({
  ok: true,
  error: null,
  result: { ecu, job, variant: ecu, jobStatus: "OKAY", systemResults: null, sets, durationMs: 1 } as JobResult,
});
const FOUR_READ: VehicleItem[] = [
  reading("UTILITY", "STATUS_ZUENDUNG", [{ STAT_ZUENDUNG: 1 }]),
  reading("UTILITY", "STATUS_UBATT", [{ STAT_UBATT: 1 }]),
  reading("TMODE", "LESE_SPANNUNG_KL30", [{ SPANNUNG_KL30: "00000000" }]),
  reading("TMODE", "LESE_SPANNUNG_KL15", [{ SPANNUNG_KL15: "00000000" }]),
];
const vehicleText = (items: VehicleItem[], sources: { ecu: string; job: string }[] = [], silent: { ecu: string; reason: string }[] = []) => formatVehicle({ items }, sources, silent);

interface StubOpts {
  health: string;
  healthError?: boolean;
  toolError?: boolean;
  /** The tool throws: the server answers with a JSON-RPC error, not a result. */
  toolThrows?: boolean;
  /** The tool never answers. */
  toolHangs?: boolean;
  /** Leave bridge_health out of the server's tools. */
  noHealth?: boolean;
  /** bridge_health throws: the server answers with a JSON-RPC error. */
  healthThrows?: boolean;
  /** bridge_health answers with these content items instead of one text item. */
  healthContent?: unknown[];
  /** Runs when the tool is called, before it answers. */
  onCall?: () => void;
  /** The tool's text (default "table"). */
  toolText?: string;
  /** Runs when bridge_health is called, before it answers. */
  onHealth?: () => void;
}

async function stub(o: StubOpts) {
  const calls: unknown[] = [];
  let health = 0;
  const server = new Server({ name: "stub", version: "0.0.0" }, { capabilities: { tools: {} } });
  const tools = [...(o.noHealth ? [] : ["bridge_health"]), "ediabas_read_faults", "ediabas_vehicle_status"];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((name) => ({ name, inputSchema: { type: "object" as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "bridge_health") {
      health++;
      o.onHealth?.();
      if (o.healthThrows) throw new Error("the health stub broke");
      if (o.healthContent) return { content: o.healthContent };
      return { content: [{ type: "text", text: o.health }], ...(o.healthError ? { isError: true } : {}) };
    }
    calls.push(req.params.arguments);
    o.onCall?.();
    if (o.toolThrows) throw new Error("the stub broke");
    if (o.toolHangs) return new Promise<never>(() => {});
    return { content: [{ type: "text", text: o.toolText ?? "table" }], ...(o.toolError ? { isError: true } : {}) };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  return { client, calls, healthCalls: () => health, close: () => client.close() };
}

describe("callOnce", () => {
  it("calls bridge_health, then the tool once, and returns both texts", async () => {
    const { client, calls } = await stub({ health: `Bridge 0.14.0\n${ENGINE}\nFrame gate: rule v2` });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] }, ZIG)).toEqual({
      health: `Bridge 0.14.0\n${ENGINE}\nFrame gate: rule v2`,
      blockedBy: [],
      result: "table",
      isError: false,
    });
    expect(calls).toEqual([{ ecus: ["X"] }]);
  });

  it("a WARNING line in bridge_health means the tool is not called", async () => {
    const { client, calls, healthCalls } = await stub({ health: `${ENGINE}\nWARNING: LATCHED since 12:00` });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] }, ZIG)).toMatchObject({
      blockedBy: ["WARNING: LATCHED since 12:00"],
      result: null,
    });
    expect(calls).toEqual([]);
    expect(healthCalls()).toBe(1);
  });

  it("an allowed warning does not block, another beside it does", async () => {
    const a = await stub({ health: `${ENGINE}\n${REPLAY_WARNING}` });
    expect((await callOnce(a.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).result).toBe("table");
    const b = await stub({ health: `${ENGINE}\n${REPLAY_WARNING}\nWARNING: screen (pid 1) has the cable open.` });
    expect((await callOnce(b.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).blockedBy).toEqual([
      "WARNING: screen (pid 1) has the cable open.",
    ]);
    expect(b.calls).toEqual([]);
  });

  // Ruling P6-F7: an allowance matches the start of the line, never a word inside it.
  it("an allowed warning matches only at the start of the line", async () => {
    const holder = "WARNING: ediabasd-replay (pid 7) has the cable open. Close it before a session.";
    const s = await stub({ health: `${ENGINE}\n${holder}` });
    expect(await callOnce(s.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).toMatchObject({ blockedBy: [holder], result: null });
    expect(s.calls).toEqual([]);
    // Ruling P6-R7 (Minor 3): an allowance that names no warning is refused before anything is called.
    for (const allow of [["replay"], ["ediabasd-replay"], ["WARNING"], ["WARNING:"], ["WARNING: "], ["Warning: this engine is a replay build"]]) {
      const r = await stub({ health: `${ENGINE}\n${holder}` });
      await expect(callOnce(r.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: allow })).rejects.toThrow(/--allow-warning/);
      expect(r.healthCalls()).toBe(0);
      expect(r.calls).toEqual([]);
    }
    // An indented WARNING is still a warning; a line that is not a WARNING never blocks.
    const c = await stub({ health: `${ENGINE}\n  WARNING: LATCHED\n  ${REPLAY_WARNING}` });
    expect(await callOnce(c.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).toMatchObject({
      blockedBy: ["  WARNING: LATCHED"],
      result: null,
    });
    const d = await stub({ health: `${ENGINE}\ncable: replay` });
    expect((await callOnce(d.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [] })).result).toBe("table");
  });

  // Ruling P6-R7 (Minor 2): WARNING in any letter case, after any leading white space.
  it("a warning in another letter case, or after tabs, blocks the call", async () => {
    const s = await stub({ health: `${ENGINE}\n\tWarning: low battery\nwarning: x` });
    expect(await callOnce(s.client, "ediabas_read_faults", {}, ZIG)).toMatchObject({ blockedBy: ["\tWarning: low battery", "warning: x"], result: null });
    expect(s.calls).toEqual([]);
    // The allowance is compared exactly: the replay text in upper case allows only the line as plan 5 writes it.
    const t = await stub({ health: `${ENGINE}\nwarning: this engine is a replay build` });
    expect((await callOnce(t.client, "ediabas_read_faults", {}, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).blockedBy).toEqual(["warning: this engine is a replay build"]);
    expect(t.calls).toEqual([]);
  });

  // Ruling P6-R7 (Minor 1): a health that says nothing is not a health that says all is well.
  it("a bridge_health with no text, or only blank lines, blocks the call", async () => {
    for (const health of ["", "\n  \n\t"]) {
      const s = await stub({ health });
      expect(await callOnce(s.client, "ediabas_read_faults", {}, ZIG)).toEqual({ health, blockedBy: ["bridge_health said nothing"], result: null, isError: false });
      expect(s.calls).toEqual([]);
    }
    const img = await stub({ health: "", healthContent: [{ type: "image", data: "AA==", mimeType: "image/png" }] });
    expect((await callOnce(img.client, "ediabas_read_faults", {}, ZIG)).blockedBy).toEqual(["bridge_health said nothing"]);
    expect(img.calls).toEqual([]);
  });

  it("a bridge_health that throws is an error, and the tool is not called", async () => {
    const s = await stub({ health: ENGINE, healthThrows: true });
    await expect(callOnce(s.client, "ediabas_read_faults", {}, ZIG)).rejects.toThrow(/the health stub broke/);
    expect(s.healthCalls()).toBe(1);
    expect(s.calls).toEqual([]);
  });

  // Ruling P6-F6: a health that failed is not a health with no warning.
  it("a bridge_health error blocks the call as a warning does", async () => {
    const { client, calls } = await stub({ health: "[engine_unavailable] the engine did not start.\nRun it by hand.", healthError: true });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] }, { ...ZIG, allowWarnings: [REPLAY_WARNING] })).toEqual({
      health: "[engine_unavailable] the engine did not start.\nRun it by hand.",
      blockedBy: ["[engine_unavailable] the engine did not start."],
      result: null,
      isError: false,
    });
    expect(calls).toEqual([]);
    const empty = await stub({ health: "", healthError: true });
    expect((await callOnce(empty.client, "ediabas_read_faults", {}, ZIG)).blockedBy).toEqual(["bridge_health answered an error with no text"]);
    expect(empty.calls).toEqual([]);
  });

  it("a tool the server does not have is an error before anything is called", async () => {
    const { client, healthCalls } = await stub({ health: ENGINE });
    await expect(callOnce(client, "ediabas_nope", {}, ZIG)).rejects.toThrow(/no tool ediabas_nope/);
    expect(healthCalls()).toBe(0);
    const n = await stub({ health: ENGINE, noHealth: true });
    await expect(callOnce(n.client, "ediabas_read_faults", {}, ZIG)).rejects.toThrow("the server has no tool bridge_health");
    expect(n.calls).toEqual([]);
  });

  it("an error result is returned as one, and the tool is not called again", async () => {
    const { client, calls } = await stub({ health: ENGINE, toolError: true });
    expect(await callOnce(client, "ediabas_read_faults", {}, ZIG)).toMatchObject({ result: "table", isError: true });
    expect(calls).toHaveLength(1);
  });

  it("a protocol error is reported and the tool is not called again", async () => {
    const { client, calls, healthCalls } = await stub({ health: ENGINE, toolThrows: true });
    await expect(callOnce(client, "ediabas_read_faults", { ecus: ["X"] }, ZIG)).rejects.toThrow(
      /ediabas_read_faults was called once and gave no result \(.*the stub broke.*\); the read may have reached the car: do not repeat it\. It was not called again/,
    );
    // Ruling P6-R7 (Minor 6): the error carries what bridge_health said before the call.
    const again = await stub({ health: `Bridge 0.14.0\n${ENGINE}\ncable: free`, toolThrows: true });
    const e = await callOnce(again.client, "ediabas_read_faults", {}, ZIG).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CallFailedError);
    expect((e as CallFailedError).health).toBe(`Bridge 0.14.0\n${ENGINE}\ncable: free`);
    expect(calls).toHaveLength(1);
    expect(healthCalls()).toBe(1);
  });

  describe("the tool's timeout (the test owns the clock)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits 120,000 ms for the tool, then reports it without a second call", async () => {
      expect(CALL_TIMEOUT_MS).toBe(120_000);
      const { client, calls, healthCalls, close } = await stub({ health: ENGINE, toolHangs: true });
      let settled: unknown = "pending";
      const p = callOnce(client, "ediabas_read_faults", {}, ZIG).then(
        (v) => (settled = v),
        (e: unknown) => (settled = e),
      );
      await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS - 1);
      expect(settled).toBe("pending");
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(settled).toBeInstanceOf(Error);
      expect((settled as Error).message).toMatch(
        /ediabas_read_faults was called once and gave no result \(.*timed out.*\); the read may have reached the car: do not repeat it\. It was not called again/i,
      );
      // Nothing more is sent however long the clock runs on.
      await vi.advanceTimersByTimeAsync(10 * CALL_TIMEOUT_MS);
      expect(calls).toHaveLength(1);
      expect(healthCalls()).toBe(1);
      await close();
    });
  });
});

// Ruling P6-R10 (final review Important 1): the call goes only to the engine named. The server's
// line is `Engine: NAME VERSION, libkline …` (server/src/format.ts, formatBridgeHealth); these
// tests build the health with that formatter.
describe("--engine: bridge_health must name exactly the engine asked for", () => {
  it("the server's own Engine line has the form the check reads", () => {
    expect(ENGINE).toMatch(/^Engine: ediabasd-zig \S/);
    expect(serverHealth("ediabasd-zig")).not.toMatch(/warning/i);
  });

  it("a whole health from the server's formatter naming the engine lets the call through", async () => {
    const s = await stub({ health: serverHealth("ediabasd-zig") });
    expect(await callOnce(s.client, "ediabas_read_faults", { ecus: ["X"] }, ZIG)).toMatchObject({ blockedBy: [], result: "table" });
    expect(s.calls).toEqual([{ ecus: ["X"] }]);
  });

  it("another engine blocks the call, and blockedBy names what health said", async () => {
    const health = serverHealth("ediabasd-net");
    const net = health.split("\n").find((l) => l.startsWith("Engine: "))!;
    const s = await stub({ health });
    const o = await callOnce(s.client, "ediabas_read_faults", {}, ZIG);
    expect(o.result).toBeNull();
    expect(o.blockedBy).toHaveLength(1);
    expect(o.blockedBy[0]).toContain("ediabasd-zig");
    expect(o.blockedBy[0]).toContain(net);
    expect(s.calls).toEqual([]);
    expect(s.healthCalls()).toBe(1);
  });

  it("a name that is only the start of the engine's name blocks (the space after the name is part of the check)", async () => {
    for (const engine of ["ediabasd", "ediabasd-z", "Ediabasd-zig"]) {
      const s = await stub({ health: serverHealth("ediabasd-zig") });
      expect((await callOnce(s.client, "ediabas_read_faults", {}, { engine })).result).toBeNull();
      expect(s.calls).toEqual([]);
    }
  });

  it("two Engine lines, or none, block the call", async () => {
    const net = serverHealth("ediabasd-net").split("\n").find((l) => l.startsWith("Engine: "))!;
    for (const health of [`${ENGINE}\n${net}`, `${ENGINE}\n  ${ENGINE}`, `${net}\n${ENGINE}`, "Bridge 0.14.0\ncable: free", `engine: ediabasd-net\n${ENGINE}`]) {
      const s = await stub({ health });
      const o = await callOnce(s.client, "ediabas_read_faults", {}, ZIG);
      expect(o.result).toBeNull();
      expect(o.blockedBy).toHaveLength(1);
      expect(s.calls).toEqual([]);
    }
    // An indented Engine line, alone, is the engine's line.
    const t = await stub({ health: `Bridge\n  ${ENGINE}` });
    expect((await callOnce(t.client, "ediabas_read_faults", {}, ZIG)).result).toBe("table");
  });

  it("an engine name that is empty or holds white space is refused before anything is called", async () => {
    for (const engine of ["", " ", "ediabasd zig", "ediabasd-zig "]) {
      const s = await stub({ health: serverHealth("ediabasd-zig") });
      await expect(callOnce(s.client, "ediabas_read_faults", {}, { engine })).rejects.toThrow(/--engine/);
      expect(s.healthCalls()).toBe(0);
      expect(s.calls).toEqual([]);
    }
  });
});

// Ruling P6-R10 (final review Important 2): the server reports a failed item as a line of an
// answer that is not an error result (server/src/formatEdiabas.ts, itemSection), so a fault read
// that read nothing answered isError false. --must-pass makes it an exit of its own.
describe("failedItems: the server's lines for an item that did not read", () => {
  it("finds the server's error line for a failed item, in both its forms", () => {
    const text = faultText(NO_ANSWER);
    expect(failedItems(text)).toEqual([text.split("\n").find((l) => l.includes("error:"))]);
    expect(failedItems(text)[0]).toMatch(/^ {2}Fault memory: error: \[ediabas_error\] /);
    const whole = faultText({ error: "[ediabas_busy] the engine is busy" });
    expect(failedItems(whole)).toEqual(["  Fault memory: error: [ediabas_busy] the engine is busy"]);
  });

  it("finds an item that answered with no result", () => {
    expect(failedItems(faultText({ ok: true, result: null, error: null }))).toEqual([expect.stringMatching(/^ {2}Fault memory: error: \[ediabas_request_lost\] /)]);
    // A 0.17.0 server's words for it.
    expect(failedItems("CAS\n  Fault memory: no result returned")).toEqual(["  Fault memory: no result returned"]);
  });

  it("finds nothing in a read that read, with faults or without", () => {
    expect(failedItems(faultText(readOk([])))).toEqual([]);
    expect(failedItems(faultText(readOk([{ F_ORT_NR: 0x2ded, F_ORT_TEXT: "synthetic fault" }])))).toEqual([]);
  });
});

// Trip F, open point 8: ediabas_vehicle_status writes each reading as a line that is not indented
// (server/src/formatEdiabas.ts, formatVehicle), so the indented pattern alone passed a failed one.
describe("failedItems: ediabas_vehicle_status's readings", () => {
  const failedKl30 = () => vehicleText([FOUR_READ[0]!, FOUR_READ[1]!, NO_ANSWER as VehicleItem, FOUR_READ[3]!]);

  it("finds a failed reading of ediabas_vehicle_status, which is not indented", () => {
    const text = failedKl30();
    const line = text.split("\n").find((l) => l.includes(": error: "))!;
    expect(line).toMatch(/^Cable KL30 \(TMODE LESE_SPANNUNG_KL30; [^)]*\): error: \[ediabas_error\] /);
    expect(failedItems(text, "ediabas_vehicle_status")).toEqual([line]);
    // A request that failed whole stands in for every reading.
    const whole = vehicleText(FOUR_READ.map(() => ({ ok: false, result: null, error: { code: "ediabas_busy", message: "busy", text: "the engine is busy" } }) as VehicleItem));
    expect(failedItems(whole, "ediabas_vehicle_status")).toHaveLength(4);
  });

  it("finds nothing in a status that read, nor in a source that is silent as expected", () => {
    expect(failedItems(vehicleText(FOUR_READ), "ediabas_vehicle_status")).toEqual([]);
    const source = { ecu: "KOMB60", job: "STATUS_KLEMMENSPANNUNG" };
    const silent = vehicleText([FOUR_READ[0]!, FOUR_READ[1]!, NO_ANSWER as VehicleItem, FOUR_READ[2]!, FOUR_READ[3]!], [source], [{ ecu: "KOMB60", reason: "synthetic" }]);
    expect(silent).toMatch(/^Voltage \(KOMB60 STATUS_KLEMMENSPANNUNG\): not answering, as expected/m);
    expect(failedItems(silent, "ediabas_vehicle_status")).toEqual([]);
    // The same source failing when it is not expected to be silent is a failed reading.
    const failed = vehicleText([FOUR_READ[0]!, FOUR_READ[1]!, NO_ANSWER as VehicleItem, FOUR_READ[2]!, FOUR_READ[3]!], [source]);
    expect(failedItems(failed, "ediabas_vehicle_status")).toEqual([failed.split("\n").find((l) => l.startsWith("Voltage (KOMB60"))]);
  });

  it("for every other tool only the indented lines count, as before", () => {
    const text = failedKl30();
    expect(failedItems(text)).toEqual([]);
    expect(failedItems(text, "ediabas_read_faults")).toEqual([]);
    const faults = faultText(NO_ANSWER);
    expect(failedItems(faults, "ediabas_read_faults")).toEqual(failedItems(faults));
    expect(failedItems(faults, "ediabas_read_faults")).toHaveLength(1);
  });
});

// Ruling P6-F5: the server gets the caller's environment, not the SDK's default six variables.
describe("serverParams", () => {
  it("passes the caller's whole environment and starts this checkout's built server with this Node", () => {
    const env = {
      HOME: "/h",
      PATH: "/bin",
      EDIABAS_BACKEND: "native",
      EDIABASD_PATH: "/opt/x/ediabasd",
      EDIABAS_AUDIT_LOG: "/t/audit.log",
      XDG_STATE_HOME: "/t/state",
      UNSET: undefined,
    };
    expect(serverParams(env, "/repo", "/usr/local/bin/node")).toEqual({
      command: "/usr/local/bin/node",
      args: ["/repo/server/dist/index.js"],
      env: {
        HOME: "/h",
        PATH: "/bin",
        EDIABAS_BACKEND: "native",
        EDIABASD_PATH: "/opt/x/ediabasd",
        EDIABAS_AUDIT_LOG: "/t/audit.log",
        XDG_STATE_HOME: "/t/state",
      },
      stderr: "inherit",
    });
  });
});

describe("parseArgs", () => {
  it("reads the flags; --allow-warning may repeat", () => {
    expect(parseArgs(["--tool", "t", "--args", '{"a":1}', "--out", "o.txt", "--allow-warning", "WARNING: one", "--engine", "ediabasd-zig", "--allow-warning", "WARNING:two"])).toEqual({
      engine: "ediabasd-zig",
      tool: "t",
      args: { a: 1 },
      out: "o.txt",
      allowWarnings: ["WARNING: one", "WARNING:two"],
      mustPass: false,
    });
    expect(parseArgs(["--engine", "e", "--must-pass", "--tool", "t", "--args", "{}", "--out", "o"]).mustPass).toBe(true);
  });

  it.each([
    [[]],
    [["--tool", "t", "--args", "{}"]],
    [["--tool", "t", "--out", "o"]],
    [["--args", "{}", "--out", "o"]],
    [["--tool", "t", "--args", "[]", "--out", "o"]],
    [["--tool", "t", "--args", "null", "--out", "o"]],
    [["--tool", "t", "--args", "3", "--out", "o"]],
    [["--tool", "t", "--args", "{nope", "--out", "o"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--retry"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "extra"]],
    [["--tool", "t", "--tool", "u", "--args", "{}", "--out", "o"]],
    [["--tool", "", "--args", "{}", "--out", "o"]],
    // Ruling P6-R7 (Minor 3): an allowance names a warning, else it would lift every block.
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", "replay"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", "WARNING"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", "WARNING:"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", "WARNING:   "]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", "warning: replay"]],
    [["--tool", "t", "--args", "{}", "--out", "o", "--allow-warning", " WARNING: replay"]],
    // Ruling P6-R10: --engine is required, once, and is one name with no white space.
    [["--tool", "t", "--args", "{}", "--out", "o"]],
    [["--engine", "", "--tool", "t", "--args", "{}", "--out", "o"]],
    [["--engine", "ediabasd zig", "--tool", "t", "--args", "{}", "--out", "o"]],
    [["--engine", "ediabasd-zig", "--engine", "ediabasd-net", "--tool", "t", "--args", "{}", "--out", "o"]],
    [["--engine", "e", "--must-pass", "--must-pass", "--tool", "t", "--args", "{}", "--out", "o"]],
  ])("refuses %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });

  // Task 4's file (ruling P6-F18) is what the trip's script passes: .tool to --tool, .args as compact JSON.
  // Trip F's status step (P1) is passed the same way from tools/sessions/session-f-status.json.
  it.each(["session-e-mcp.json", "session-f-status.json"])("accepts the trip's call from tools/sessions/%s unchanged", async (name) => {
    const file = JSON.parse(readFileSync(new URL(`../sessions/${name}`, import.meta.url), "utf8")) as { tool: string; args: Record<string, unknown> };
    const a = parseArgs(["--engine", "ediabasd-zig", "--tool", file.tool, "--args", JSON.stringify(file.args), "--out", "o.txt"]);
    expect(a).toEqual({ engine: "ediabasd-zig", tool: file.tool, args: file.args, out: "o.txt", allowWarnings: [], mustPass: false });
  });
});

describe("main", () => {
  let dir: string;
  let stdout: string[];
  let stderr: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcp-call-"));
    stdout = [];
    stderr = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function runMain(argv: string[], s: Awaited<ReturnType<typeof stub>> | null) {
    let connects = 0;
    let closes = 0;
    const code = await main(argv, {
      connect: async () => {
        connects++;
        if (s === null) throw new Error("the server did not start");
        return { client: s.client, close: async () => (closes++, s.close()) };
      },
      out: (t) => stdout.push(t),
      err: (t) => stderr.push(t),
    });
    return { code, connects, closes };
  }

  it("exit 0: writes both sections to the file and to stdout", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: `Bridge 0.14.0\n${ENGINE}` });
    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", '{"ecus":["X"]}', "--out", out], s)).toEqual({ code: 0, connects: 1, closes: 1 });
    const text = `## bridge_health\nBridge 0.14.0\n${ENGINE}\n## ediabas_read_faults\ntable\n`;
    expect(readFileSync(out, "utf8")).toBe(text);
    expect(stdout.join("")).toBe(text);
    expect(s.calls).toEqual([{ ecus: ["X"] }]);
  });

  it("exit 3: a warning blocked the call; the file says what blocked it", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: `${ENGINE}\nWARNING: a\nWARNING: b` });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(3);
    expect(readFileSync(out, "utf8")).toBe(`## bridge_health\n${ENGINE}\nWARNING: a\nWARNING: b\n## ediabas_read_faults\n(not called: WARNING: a; WARNING: b)\n`);
    expect(s.calls).toEqual([]);
  });

  it("an allowed warning is passed through --allow-warning", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: `${ENGINE}\n${REPLAY_WARNING}` });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out, "--allow-warning", REPLAY_WARNING], s)).code).toBe(0);
    expect(s.calls).toHaveLength(1);
  });

  it("exit 1: an error result is written, and the tool is called once", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: ENGINE, toolError: true });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(1);
    expect(readFileSync(out, "utf8")).toBe(`## bridge_health\n${ENGINE}\n## ediabas_read_faults\ntable\n`);
    expect(s.calls).toHaveLength(1);
  });

  it("exit 1 and no file when anything throws: a missing tool, a server that does not start, a lost call", async () => {
    const out = join(dir, "r.txt");
    const missing = await stub({ health: ENGINE });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_nope", "--args", "{}", "--out", out], missing)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the server has no tool ediabas_nope/);
    expect(existsSync(out)).toBe(false);

    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], null)).toEqual({ code: 1, connects: 1, closes: 0 });
    expect(stderr.join("\n")).toMatch(/the server did not start/);
    expect(existsSync(out)).toBe(false);

    const lost = await stub({ health: ENGINE, toolThrows: true });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], lost)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the read may have reached the car: do not repeat it\. It was not called again/);
    // Ruling P6-R7 (Minor 6): what bridge_health said before the call is on stderr.
    expect(stderr.join("\n")).toContain(`## bridge_health\n${ENGINE}\n`);
    expect(existsSync(out)).toBe(false);
    expect(lost.calls).toHaveLength(1);

    const sick = await stub({ health: ENGINE, healthThrows: true });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], sick)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the health stub broke/);
    expect(existsSync(out)).toBe(false);
    expect(sick.calls).toEqual([]);
  });

  it("exit 3: bridge_health names another engine; the file says what blocked it", async () => {
    const out = join(dir, "r.txt");
    const health = serverHealth("ediabasd-net");
    const s = await stub({ health });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(3);
    const text = readFileSync(out, "utf8");
    expect(text.startsWith(`## bridge_health\n${health}\n## ediabas_read_faults\n(not called: `)).toBe(true);
    expect(text).toMatch(/not called: .*ediabasd-zig.*Engine: ediabasd-net /);
    expect(s.calls).toEqual([]);
  });

  it("exit 2 without --engine, before the server starts", async () => {
    const s = await stub({ health: ENGINE });
    expect(await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, "r.txt")], s)).toEqual({ code: 2, connects: 0, closes: 0 });
    expect(stderr.join("\n")).toMatch(/--engine/);
    expect(s.healthCalls()).toBe(0);
  });

  it("exit 3: a bridge_health that says nothing blocks the call", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: "" });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(3);
    expect(readFileSync(out, "utf8")).toBe("## bridge_health\n\n## ediabas_read_faults\n(not called: bridge_health said nothing)\n");
    expect(s.calls).toEqual([]);
  });

  // Fix round 1, Important 1: an --out that could not be written is refused before the server starts.
  it("exit 2 before the server starts: a dangling link, a missing folder, a folder that is a file, one that cannot be written", async () => {
    const dangling = join(dir, "link.txt");
    symlinkSync(join(dir, "nowhere.txt"), dangling);
    const file = join(dir, "file");
    writeFileSync(file, "");
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o555);
    try {
      for (const out of [dangling, join(dir, "missing", "r.txt"), join(file, "r.txt"), join(locked, "r.txt")]) {
        const s = await stub({ health: ENGINE });
        stderr = [];
        expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).toEqual({ code: 2, connects: 0, closes: 0 });
        expect(stderr.join("\n")).toMatch(/--out/);
        expect(s.healthCalls()).toBe(0);
        expect(s.calls).toEqual([]);
      }
      expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
      expect(readdirSync(locked)).toEqual([]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  // Fix round 1, Important 1: the one read is printed before it is filed; a write that fails after
  // the call loses nothing that was printed, and says the call was made.
  it("exit 5: the write fails after the call; the result was printed first and the call is not repeated", async () => {
    const text = `## bridge_health\n${ENGINE}\n## ediabas_read_faults\ntable\n`;
    // A file put at --out between the check and the write.
    const out = join(dir, "r.txt");
    const raced = await stub({ health: ENGINE, onCall: () => writeFileSync(out, "someone else's") });
    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], raced)).toEqual({ code: 5, connects: 1, closes: 1 });
    expect(stdout.join("")).toBe(text);
    expect(stderr.join("\n")).toMatch(/the result above was not written to .*r\.txt \(.*EEXIST.*\); the call was made: do not repeat it/);
    expect(readFileSync(out, "utf8")).toBe("someone else's");
    expect(raced.calls).toHaveLength(1);
    expect(raced.healthCalls()).toBe(1);

    // The folder removed between the check and the write.
    stdout = [];
    stderr = [];
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const gone = await stub({ health: ENGINE, onCall: () => rmSync(sub, { recursive: true }) });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(sub, "r.txt")], gone)).code).toBe(5);
    expect(stdout.join("")).toBe(text);
    expect(stderr.join("\n")).toMatch(/not written .*ENOENT.*the call was made: do not repeat it/);
    expect(gone.calls).toHaveLength(1);
  });

  // Deferred minor N1 (ruling P6-R10): 5 means only "the call was made, the file is missing"; a
  // blocked call is 3 whatever became of its file.
  it("exit 3, not 5: a blocked call whose file could not be written", async () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const s = await stub({ health: `${ENGINE}\nWARNING: LATCHED`, onHealth: () => rmSync(sub, { recursive: true }) });
    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(sub, "r.txt")], s)).toEqual({ code: 3, connects: 1, closes: 1 });
    expect(stdout.join("")).toBe(`## bridge_health\n${ENGINE}\nWARNING: LATCHED\n## ediabas_read_faults\n(not called: WARNING: LATCHED)\n`);
    expect(stderr.join("\n")).toMatch(/not written .*ENOENT.*the tool was not called/);
    expect(s.calls).toEqual([]);
  });

  // Ruling P6-R10 (final review Important 2).
  it("--must-pass: exit 4 when an item of the answer failed; the result is still printed and filed, and the call made once", async () => {
    const out = join(dir, "r.txt");
    const toolText = faultText(NO_ANSWER);
    const s = await stub({ health: ENGINE, toolText });
    expect(await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_read_faults", "--args", '{"ecus":["NVE_65"]}', "--out", out], s)).toEqual({ code: 4, connects: 1, closes: 1 });
    const text = `## bridge_health\n${ENGINE}\n## ediabas_read_faults\n${toolText}\n`;
    expect(stdout.join("")).toBe(text);
    expect(readFileSync(out, "utf8")).toBe(text);
    expect(stderr.join("\n")).toMatch(/the call was made and an item failed/);
    expect(stderr.join("\n")).toContain(failedItems(toolText)[0]!.trim());
    expect(s.calls).toHaveLength(1);
    expect(s.healthCalls()).toBe(1);
  });

  it("--must-pass: a read that read exits 0; without --must-pass a failed item is exit 0 as before", async () => {
    const good = await stub({ health: ENGINE, toolText: faultText(readOk([])) });
    expect((await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, "a.txt")], good)).code).toBe(0);
    const failed = await stub({ health: ENGINE, toolText: faultText(NO_ANSWER) });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, "b.txt")], failed)).code).toBe(0);
  });

  // Final review Minor 8: an answer with no text measured nothing.
  it("--must-pass: an answer with no text, or only blank lines, is exit 4; without the flag exit 0 as before", async () => {
    for (const [i, toolText] of ["", "\n  \n"].entries()) {
      stderr = [];
      const s = await stub({ health: ENGINE, toolText });
      expect((await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, `e${i}.txt`)], s)).code).toBe(4);
      expect(stderr.join("\n")).toMatch(/the call was made and its answer is empty/);
      expect(s.calls).toHaveLength(1);
      const t = await stub({ health: ENGINE, toolText });
      expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, `f${i}.txt`)], t)).code).toBe(0);
    }
  });

  // Trip F, open point 8.
  it("--must-pass: ediabas_vehicle_status with a failed reading is exit 4; one that read is exit 0; without the flag exit 0", async () => {
    const toolText = vehicleText([FOUR_READ[0]!, NO_ANSWER as VehicleItem, FOUR_READ[2]!, FOUR_READ[3]!]);
    const s = await stub({ health: ENGINE, toolText });
    expect(await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_vehicle_status", "--args", "{}", "--out", join(dir, "s.txt")], s)).toEqual({ code: 4, connects: 1, closes: 1 });
    expect(stderr.join("\n")).toMatch(/the call was made and an item failed \(--must-pass\): Cable supply \(UTILITY STATUS_UBATT; [^)]*\): error: /);
    expect(s.calls).toHaveLength(1);
    const good = await stub({ health: ENGINE, toolText: vehicleText(FOUR_READ) });
    expect((await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_vehicle_status", "--args", "{}", "--out", join(dir, "g.txt")], good)).code).toBe(0);
    const t = await stub({ health: ENGINE, toolText });
    expect((await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_vehicle_status", "--args", "{}", "--out", join(dir, "n.txt")], t)).code).toBe(0);
  });

  it("--must-pass: an error result is still exit 1", async () => {
    const s = await stub({ health: ENGINE, toolError: true, toolText: faultText(NO_ANSWER) });
    expect((await runMain(["--engine", "ediabasd-zig", "--must-pass", "--tool", "ediabas_read_faults", "--args", "{}", "--out", join(dir, "r.txt")], s)).code).toBe(1);
  });

  it("exit 2: a usage error, and an --out that exists, before the server starts", async () => {
    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "[1]", "--out", join(dir, "r.txt")], null)).toEqual({ code: 2, connects: 0, closes: 0 });
    const out = join(dir, "exists.txt");
    writeFileSync(out, "earlier");
    expect(await runMain(["--engine", "ediabasd-zig", "--tool", "ediabas_read_faults", "--args", "{}", "--out", out], null)).toEqual({ code: 2, connects: 0, closes: 0 });
    expect(stderr.join("\n")).toMatch(/exists/);
    expect(readFileSync(out, "utf8")).toBe("earlier");
  });

  it("the trip's call from tools/sessions/session-e-mcp.json goes to the server as written", async () => {
    const file = JSON.parse(readFileSync(new URL("../sessions/session-e-mcp.json", import.meta.url), "utf8")) as { tool: string; args: Record<string, unknown> };
    const s = await stub({ health: ENGINE });
    const r = await runMain(["--engine", "ediabasd-zig", "--tool", file.tool, "--args", JSON.stringify(file.args), "--out", join(dir, "r.txt")], s);
    expect(r.code).toBe(0);
    expect(s.calls).toEqual([file.args]);
  });
});
