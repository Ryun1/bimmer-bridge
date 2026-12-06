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
import { CALL_TIMEOUT_MS, CallFailedError, callOnce, serverParams } from "../mcp-call-lib.ts";
import { main, parseArgs } from "../mcp-call.ts";

const REPLAY_WARNING = "WARNING: this engine is a replay build";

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
}

async function stub(o: StubOpts) {
  const calls: unknown[] = [];
  let health = 0;
  const server = new Server({ name: "stub", version: "0.0.0" }, { capabilities: { tools: {} } });
  const tools = [...(o.noHealth ? [] : ["bridge_health"]), "ediabas_read_faults"];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((name) => ({ name, inputSchema: { type: "object" as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "bridge_health") {
      health++;
      if (o.healthThrows) throw new Error("the health stub broke");
      if (o.healthContent) return { content: o.healthContent };
      return { content: [{ type: "text", text: o.health }], ...(o.healthError ? { isError: true } : {}) };
    }
    calls.push(req.params.arguments);
    o.onCall?.();
    if (o.toolThrows) throw new Error("the stub broke");
    if (o.toolHangs) return new Promise<never>(() => {});
    return { content: [{ type: "text", text: "table" }], ...(o.toolError ? { isError: true } : {}) };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  return { client, calls, healthCalls: () => health, close: () => client.close() };
}

describe("callOnce", () => {
  it("calls bridge_health, then the tool once, and returns both texts", async () => {
    const { client, calls } = await stub({ health: "Bridge 0.14.0\nFrame gate: rule v2" });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] })).toEqual({
      health: "Bridge 0.14.0\nFrame gate: rule v2",
      blockedBy: [],
      result: "table",
      isError: false,
    });
    expect(calls).toEqual([{ ecus: ["X"] }]);
  });

  it("a WARNING line in bridge_health means the tool is not called", async () => {
    const { client, calls, healthCalls } = await stub({ health: "ok\nWARNING: LATCHED since 12:00" });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] })).toMatchObject({
      blockedBy: ["WARNING: LATCHED since 12:00"],
      result: null,
    });
    expect(calls).toEqual([]);
    expect(healthCalls()).toBe(1);
  });

  it("an allowed warning does not block, another beside it does", async () => {
    const a = await stub({ health: REPLAY_WARNING });
    expect((await callOnce(a.client, "ediabas_read_faults", {}, { allowWarnings: [REPLAY_WARNING] })).result).toBe("table");
    const b = await stub({ health: `${REPLAY_WARNING}\nWARNING: screen (pid 1) has the cable open.` });
    expect((await callOnce(b.client, "ediabas_read_faults", {}, { allowWarnings: [REPLAY_WARNING] })).blockedBy).toEqual([
      "WARNING: screen (pid 1) has the cable open.",
    ]);
    expect(b.calls).toEqual([]);
  });

  // Ruling P6-F7: an allowance matches the start of the line, never a word inside it.
  it("an allowed warning matches only at the start of the line", async () => {
    const holder = "WARNING: ediabasd-replay (pid 7) has the cable open. Close it before a session.";
    const s = await stub({ health: holder });
    expect(await callOnce(s.client, "ediabas_read_faults", {}, { allowWarnings: [REPLAY_WARNING] })).toMatchObject({ blockedBy: [holder], result: null });
    expect(s.calls).toEqual([]);
    // Ruling P6-R7 (Minor 3): an allowance that names no warning is refused before anything is called.
    for (const allow of [["replay"], ["ediabasd-replay"], ["WARNING"], ["WARNING:"], ["WARNING: "], ["Warning: this engine is a replay build"]]) {
      const r = await stub({ health: holder });
      await expect(callOnce(r.client, "ediabas_read_faults", {}, { allowWarnings: allow })).rejects.toThrow(/--allow-warning/);
      expect(r.healthCalls()).toBe(0);
      expect(r.calls).toEqual([]);
    }
    // An indented WARNING is still a warning; a line that is not a WARNING never blocks.
    const c = await stub({ health: `engine: ediabasd-replay\n  WARNING: LATCHED\n  ${REPLAY_WARNING}` });
    expect(await callOnce(c.client, "ediabas_read_faults", {}, { allowWarnings: [REPLAY_WARNING] })).toMatchObject({
      blockedBy: ["  WARNING: LATCHED"],
      result: null,
    });
    const d = await stub({ health: "engine: ediabasd-replay\ncable: replay" });
    expect((await callOnce(d.client, "ediabas_read_faults", {}, { allowWarnings: [] })).result).toBe("table");
  });

  // Ruling P6-R7 (Minor 2): WARNING in any letter case, after any leading white space.
  it("a warning in another letter case, or after tabs, blocks the call", async () => {
    const s = await stub({ health: "ok\n\tWarning: low battery\nwarning: x" });
    expect(await callOnce(s.client, "ediabas_read_faults", {})).toMatchObject({ blockedBy: ["\tWarning: low battery", "warning: x"], result: null });
    expect(s.calls).toEqual([]);
    // The allowance is compared exactly: the replay text in upper case allows only the line as plan 5 writes it.
    const t = await stub({ health: "warning: this engine is a replay build" });
    expect((await callOnce(t.client, "ediabas_read_faults", {}, { allowWarnings: [REPLAY_WARNING] })).blockedBy).toEqual(["warning: this engine is a replay build"]);
    expect(t.calls).toEqual([]);
  });

  // Ruling P6-R7 (Minor 1): a health that says nothing is not a health that says all is well.
  it("a bridge_health with no text, or only blank lines, blocks the call", async () => {
    for (const health of ["", "\n  \n\t"]) {
      const s = await stub({ health });
      expect(await callOnce(s.client, "ediabas_read_faults", {})).toEqual({ health, blockedBy: ["bridge_health said nothing"], result: null, isError: false });
      expect(s.calls).toEqual([]);
    }
    const img = await stub({ health: "", healthContent: [{ type: "image", data: "AA==", mimeType: "image/png" }] });
    expect((await callOnce(img.client, "ediabas_read_faults", {})).blockedBy).toEqual(["bridge_health said nothing"]);
    expect(img.calls).toEqual([]);
  });

  it("a bridge_health that throws is an error, and the tool is not called", async () => {
    const s = await stub({ health: "ok", healthThrows: true });
    await expect(callOnce(s.client, "ediabas_read_faults", {})).rejects.toThrow(/the health stub broke/);
    expect(s.healthCalls()).toBe(1);
    expect(s.calls).toEqual([]);
  });

  // Ruling P6-F6: a health that failed is not a health with no warning.
  it("a bridge_health error blocks the call as a warning does", async () => {
    const { client, calls } = await stub({ health: "[engine_unavailable] the engine did not start.\nRun it by hand.", healthError: true });
    expect(await callOnce(client, "ediabas_read_faults", { ecus: ["X"] }, { allowWarnings: [REPLAY_WARNING] })).toEqual({
      health: "[engine_unavailable] the engine did not start.\nRun it by hand.",
      blockedBy: ["[engine_unavailable] the engine did not start."],
      result: null,
      isError: false,
    });
    expect(calls).toEqual([]);
    const empty = await stub({ health: "", healthError: true });
    expect((await callOnce(empty.client, "ediabas_read_faults", {})).blockedBy).toEqual(["bridge_health answered an error with no text"]);
    expect(empty.calls).toEqual([]);
  });

  it("a tool the server does not have is an error before anything is called", async () => {
    const { client, healthCalls } = await stub({ health: "ok" });
    await expect(callOnce(client, "ediabas_nope", {})).rejects.toThrow(/no tool ediabas_nope/);
    expect(healthCalls()).toBe(0);
    const n = await stub({ health: "ok", noHealth: true });
    await expect(callOnce(n.client, "ediabas_read_faults", {})).rejects.toThrow("the server has no tool bridge_health");
    expect(n.calls).toEqual([]);
  });

  it("an error result is returned as one, and the tool is not called again", async () => {
    const { client, calls } = await stub({ health: "ok", toolError: true });
    expect(await callOnce(client, "ediabas_read_faults", {})).toMatchObject({ result: "table", isError: true });
    expect(calls).toHaveLength(1);
  });

  it("a protocol error is reported and the tool is not called again", async () => {
    const { client, calls, healthCalls } = await stub({ health: "ok", toolThrows: true });
    await expect(callOnce(client, "ediabas_read_faults", { ecus: ["X"] })).rejects.toThrow(
      /ediabas_read_faults was called once and gave no result \(.*the stub broke.*\); the read may have reached the car: do not repeat it\. It was not called again/,
    );
    // Ruling P6-R7 (Minor 6): the error carries what bridge_health said before the call.
    const again = await stub({ health: "Bridge 0.14.0\ncable: free", toolThrows: true });
    const e = await callOnce(again.client, "ediabas_read_faults", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CallFailedError);
    expect((e as CallFailedError).health).toBe("Bridge 0.14.0\ncable: free");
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
      const { client, calls, healthCalls, close } = await stub({ health: "ok", toolHangs: true });
      let settled: unknown = "pending";
      const p = callOnce(client, "ediabas_read_faults", {}).then(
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
      args: ["/repo/mac-mcp/dist/index.js"],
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
    expect(parseArgs(["--tool", "t", "--args", '{"a":1}', "--out", "o.txt", "--allow-warning", "WARNING: one", "--allow-warning", "WARNING:two"])).toEqual({
      tool: "t",
      args: { a: 1 },
      out: "o.txt",
      allowWarnings: ["WARNING: one", "WARNING:two"],
    });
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
  ])("refuses %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });

  // Task 4's file (ruling P6-F18) is what the trip's script passes: .tool to --tool, .args as compact JSON.
  it("accepts the trip's call from dev/m2/session-e-mcp.json unchanged", async () => {
    const file = JSON.parse(readFileSync(new URL("../m2/session-e-mcp.json", import.meta.url), "utf8")) as { tool: string; args: Record<string, unknown> };
    const a = parseArgs(["--tool", file.tool, "--args", JSON.stringify(file.args), "--out", "o.txt"]);
    expect(a).toEqual({ tool: file.tool, args: file.args, out: "o.txt", allowWarnings: [] });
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
    const s = await stub({ health: "Bridge 0.14.0" });
    expect(await runMain(["--tool", "ediabas_read_faults", "--args", '{"ecus":["X"]}', "--out", out], s)).toEqual({ code: 0, connects: 1, closes: 1 });
    const text = "## bridge_health\nBridge 0.14.0\n## ediabas_read_faults\ntable\n";
    expect(readFileSync(out, "utf8")).toBe(text);
    expect(stdout.join("")).toBe(text);
    expect(s.calls).toEqual([{ ecus: ["X"] }]);
  });

  it("exit 3: a warning blocked the call; the file says what blocked it", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: "ok\nWARNING: a\nWARNING: b" });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(3);
    expect(readFileSync(out, "utf8")).toBe("## bridge_health\nok\nWARNING: a\nWARNING: b\n## ediabas_read_faults\n(not called: WARNING: a; WARNING: b)\n");
    expect(s.calls).toEqual([]);
  });

  it("an allowed warning is passed through --allow-warning", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: REPLAY_WARNING });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out, "--allow-warning", REPLAY_WARNING], s)).code).toBe(0);
    expect(s.calls).toHaveLength(1);
  });

  it("exit 1: an error result is written, and the tool is called once", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: "ok", toolError: true });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(1);
    expect(readFileSync(out, "utf8")).toBe("## bridge_health\nok\n## ediabas_read_faults\ntable\n");
    expect(s.calls).toHaveLength(1);
  });

  it("exit 1 and no file when anything throws: a missing tool, a server that does not start, a lost call", async () => {
    const out = join(dir, "r.txt");
    const missing = await stub({ health: "ok" });
    expect((await runMain(["--tool", "ediabas_nope", "--args", "{}", "--out", out], missing)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the server has no tool ediabas_nope/);
    expect(existsSync(out)).toBe(false);

    expect(await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], null)).toEqual({ code: 1, connects: 1, closes: 0 });
    expect(stderr.join("\n")).toMatch(/the server did not start/);
    expect(existsSync(out)).toBe(false);

    const lost = await stub({ health: "ok", toolThrows: true });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], lost)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the read may have reached the car: do not repeat it\. It was not called again/);
    // Ruling P6-R7 (Minor 6): what bridge_health said before the call is on stderr.
    expect(stderr.join("\n")).toContain("## bridge_health\nok\n");
    expect(existsSync(out)).toBe(false);
    expect(lost.calls).toHaveLength(1);

    const sick = await stub({ health: "ok", healthThrows: true });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], sick)).code).toBe(1);
    expect(stderr.join("\n")).toMatch(/the health stub broke/);
    expect(existsSync(out)).toBe(false);
    expect(sick.calls).toEqual([]);
  });

  it("exit 3: a bridge_health that says nothing blocks the call", async () => {
    const out = join(dir, "r.txt");
    const s = await stub({ health: "" });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).code).toBe(3);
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
        const s = await stub({ health: "ok" });
        stderr = [];
        expect(await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], s)).toEqual({ code: 2, connects: 0, closes: 0 });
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
    const text = "## bridge_health\nok\n## ediabas_read_faults\ntable\n";
    // A file put at --out between the check and the write.
    const out = join(dir, "r.txt");
    const raced = await stub({ health: "ok", onCall: () => writeFileSync(out, "someone else's") });
    expect(await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], raced)).toEqual({ code: 5, connects: 1, closes: 1 });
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
    const gone = await stub({ health: "ok", onCall: () => rmSync(sub, { recursive: true }) });
    expect((await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", join(sub, "r.txt")], gone)).code).toBe(5);
    expect(stdout.join("")).toBe(text);
    expect(stderr.join("\n")).toMatch(/not written .*ENOENT.*the call was made: do not repeat it/);
    expect(gone.calls).toHaveLength(1);
  });

  it("exit 2: a usage error, and an --out that exists, before the server starts", async () => {
    expect(await runMain(["--tool", "ediabas_read_faults", "--args", "[1]", "--out", join(dir, "r.txt")], null)).toEqual({ code: 2, connects: 0, closes: 0 });
    const out = join(dir, "exists.txt");
    writeFileSync(out, "earlier");
    expect(await runMain(["--tool", "ediabas_read_faults", "--args", "{}", "--out", out], null)).toEqual({ code: 2, connects: 0, closes: 0 });
    expect(stderr.join("\n")).toMatch(/exists/);
    expect(readFileSync(out, "utf8")).toBe("earlier");
  });

  it("the trip's call from dev/m2/session-e-mcp.json goes to the server as written", async () => {
    const file = JSON.parse(readFileSync(new URL("../m2/session-e-mcp.json", import.meta.url), "utf8")) as { tool: string; args: Record<string, unknown> };
    const s = await stub({ health: "ok" });
    const r = await runMain(["--tool", file.tool, "--args", JSON.stringify(file.args), "--out", join(dir, "r.txt")], s);
    expect(r.code).toBe(0);
    expect(s.calls).toEqual([file.args]);
  });
});
