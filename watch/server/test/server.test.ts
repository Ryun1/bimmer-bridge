import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCH_PATHS, WatchClient, type TokenSource } from "../src/client.js";
import { loadWatchConfig } from "../src/config.js";
import type { ExecFileFn } from "../src/locate.js";
import { WATCH_INSTRUCTIONS, WATCH_TOOLS, buildWatchServer, type WatchTools } from "../src/server.js";
import { AGENT_TOKEN, healthBody, startFakeAgent, type FakeAgent } from "./fixtures.js";
import { agentErr, stubHandler, type Responder } from "./stubAgent.js";

/** Every request a fake agent in this file received; checked in afterAll. */
const received: { method: string; path: string }[] = [];

let agent: FakeAgent;
beforeEach(async () => {
  agent = await startFakeAgent(stubHandler());
});
afterEach(async () => {
  received.push(...agent.requests.map((r) => ({ method: r.method, path: r.path })));
  await agent.close();
});

// Across this whole file (whichever tests ran): the tools sent nothing but GETs to the watch paths.
afterAll(() => {
  for (const r of received) {
    expect(r.method, r.path).toBe("GET");
    expect(WATCH_PATHS, r.path).toContain(new URL(r.path, "http://stub").pathname);
  }
});

const tokens: TokenSource = { get: async () => AGENT_TOKEN, refresh: async () => AGENT_TOKEN };

/** `client`: in place of a WatchClient on the fake agent (only the internal-error test). */
async function connect(o: { client?: WatchTools } = {}) {
  const { config } = loadWatchConfig({ EDIABAS_AGENT_URL: agent.url, EDIABAS_AGENT_TOKEN: AGENT_TOKEN }, "/nonexistent-home");
  const execFile = vi.fn<ExecFileFn>(async (file) => {
    throw new Error(`unexpected command ${file}`);
  });
  const logs: string[] = [];
  const watch = new WatchClient({
    config,
    tokens,
    sources: { readFile: async () => "", execFile, networkInterfaces: () => ({}) },
  });
  const server = buildWatchServer({ client: o.client ?? watch, redact: (t) => t.split(AGENT_TOKEN).join("[redacted]"), log: (m) => logs.push(m) });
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
  return { client, call, logs, execFile };
}

function override(key: string, r: Responder): void {
  agent.setHandler(stubHandler({ [key]: r }));
}

/** Requests other than the /hello proof. */
function toolRequests(): FakeAgent["requests"] {
  return agent.requests.filter((r) => !r.path.startsWith("/hello?"));
}

describe("tool list and instructions", () => {
  it("offers exactly the five vm_* tools, all read-only", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...WATCH_TOOLS]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
    }
  });

  it("no tool description names EDIABAS's DLL, a job policy, approvals or the telegram rule", async () => {
    const { client } = await connect();
    for (const t of (await client.listTools()).tools) expect(t.description, t.name).not.toMatch(/DLL|[Pp]olicy|[Aa]pprov|[Tt]elegram|ediabas_/);
  });

  it("the instructions name the five tools, say vm_health comes first, and that no car is read and no job run", async () => {
    const { client } = await connect();
    const text = client.getInstructions() ?? "";
    expect(text).toBe(WATCH_INSTRUCTIONS);
    for (const t of WATCH_TOOLS) expect(text).toContain(t);
    expect(text).toMatch(/Call vm_health first/);
    expect(text).toMatch(/reads no car and runs no job/);
    expect(text).not.toMatch(/ediabas_|[Pp]olicy|[Tt]elegram/);
  });
});

describe("vm_health", () => {
  it("says the agent, the session and the BMW tools, and nothing of EDIABAS", async () => {
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.isError).toBeFalsy();
    const text = r.text;
    expect(text).toContain("Agent: ediabas-bridge-agent");
    expect(text).toContain("BMW tools running:");
    expect(text).not.toMatch(/EDIABAS DLL|EDIABAS:|[Pp]olicy|[Aa]pprov|[Tt]elegram/);
  });

  it("is the agent, Windows, the session, the user, the address and the BMW tools, line for line", async () => {
    override("GET /health", () => ({ status: 200, body: healthBody() }));
    const { call } = await connect();
    expect((await call("vm_health")).text.split("\n")).toEqual([
      "Agent: ediabas-bridge-agent 0.1.0, up 8m 32s (since 2026-11-21T15:04:05Z)",
      "Windows: Microsoft Windows 10.0.26100 (OS Arm64, agent process X86)",
      "Windows session 1 (interactive)",
      "User: user; elevated: no",
      "Listening on: 192.168.64.3:8765 (gateway 192.168.64.1)",
      "BMW tools running: INPALOAD (pid 4312) — the diagnostic cable is unavailable to the bridge while they run.",
    ]);
  });

  it("asks the agent for /health only", async () => {
    const { call } = await connect();
    await call("vm_health");
    expect(toolRequests().map((q) => `${q.method} ${q.path}`)).toEqual(["GET /health"]);
  });
});

describe("vm_list_windows", () => {
  it("lists the windows as a table, front-most first", async () => {
    const { call } = await connect();
    const r = await call("vm_list_windows");
    expect(r.isError).toBeFalsy();
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("2 windows (front-most first):");
    expect(r.text).toContain("INPA - BMW Group");
    expect(toolRequests().map((q) => q.path)).toEqual(["/windows"]);
  });

  it("maps window_not_found from an older agent's answer", async () => {
    override("GET /windows", () => agentErr(404, "window_not_found", "x"));
    const { call } = await connect();
    const r = await call("vm_list_windows");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[window_not_found\] .*vm_list_windows/);
  });
});

describe("vm_screenshot", () => {
  it("returns the image and its caption", async () => {
    const { call } = await connect();
    const r = await call("vm_screenshot", { window: "INPA" });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(Buffer.from(r.content[0]!.data!, "base64")).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]));
    expect(r.text).toBe('Window "INPA - BMW Group ü" (0x000A0B2C), 1280x800, captured with printwindow.');
    expect(r.text.split("\n")).toHaveLength(1);
    expect(toolRequests()[0]!.path).toBe("/screen/capture?window=INPA&maxEdge=1600");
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
    expect(r.text).toMatch(/^\[bad_response\] .*did not match the expected format/);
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

  it("reads a log with a header line and the file's text between the opening and closing lines", async () => {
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

  it("a second read gets another tag", async () => {
    const { call } = await connect();
    const tagOf = (t: string) => /\[end of file text ([0-9a-f]{32})\]$/.exec(t)?.[1];
    const a = tagOf((await call("vm_logs_read", { path: "C:\\a.trc" })).text);
    const b = tagOf((await call("vm_logs_read", { path: "C:\\a.trc" })).text);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("vm_logs_read reads the last 16384 bytes by default, and at most 65536", async () => {
    const { call } = await connect();
    await call("vm_logs_read", { path: "C:\\a.trc" });
    expect(new URL(toolRequests()[0]!.path, "http://x").searchParams.get("tailBytes")).toBe("16384");
    expect((await call("vm_logs_read", { path: "C:\\a.trc", tailBytes: 65537 })).isError).toBe(true);
    expect((await call("vm_logs_read", { path: "C:\\a.trc", offset: 0, length: 65537 })).isError).toBe(true);
    expect(toolRequests()).toHaveLength(1);
  });

  it("refuses tailBytes together with offset/length, and offset without length, before any request", async () => {
    const { call } = await connect();
    const a = await call("vm_logs_read", { path: "C:\\x.log", tailBytes: 10, offset: 0, length: 5 });
    expect(a.isError).toBe(true);
    expect(a.text).toMatch(/^\[invalid_arguments\] Give either tailBytes, or offset and length/);
    const b = await call("vm_logs_read", { path: "C:\\x.log", offset: 5 });
    expect(b.isError).toBe(true);
    expect(b.text).toMatch(/^\[invalid_arguments\] offset and length go together/);
    expect(toolRequests()).toHaveLength(0);
  });

  it("sends offset and length when both are given", async () => {
    const { call } = await connect();
    await call("vm_logs_read", { path: "C:\\a.trc", offset: 10, length: 20 });
    const q = new URL(toolRequests()[0]!.path, "http://x").searchParams;
    expect(Object.fromEntries(q)).toEqual({ path: "C:\\a.trc", offset: "10", length: "20" });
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

  it("a 65536-byte log stays under the text budget and ends with the hint, without the closing line", async () => {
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
    expect(r.text.length).toBeLessThanOrEqual(60_000);
    expect(r.text.split("\n").at(-1)).toMatch(/^… cut at \d+ of \d+ characters\. .*(tailBytes|offset and length).*grep/);
    expect(r.text.split("\n")[2]).toMatch(/^The file's own text follows, .*If that line is missing, the answer was cut/);
    expect(r.text).not.toMatch(/^\[end of file text /m);
  });
});

describe("errors", () => {
  it("start with their code in brackets, and the token never reaches the text", async () => {
    agent.setHandler(stubHandler({}, "another_token_0123456789abcdef"));
    const { call } = await connect();
    const r = await call("vm_health");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[wrong_service\] /);
    expect(r.text).not.toContain(AGENT_TOKEN);
  });

  it("anything thrown that is not the server's own error is internal_error, logged with the token redacted", async () => {
    const boom = async (): Promise<never> => {
      throw new TypeError(`boom ${AGENT_TOKEN}`);
    };
    const { call, logs } = await connect({ client: { health: boom, listWindows: boom, capture: boom, listLogs: boom, readLog: boom } });
    const r = await call("vm_health");
    expect(r.isError).toBe(true);
    expect(r.text).toBe("[internal_error] Internal error in the bimmer-vm-watch MCP server: boom [redacted]");
    expect(logs).toEqual(["vm_health: Internal error in the bimmer-vm-watch MCP server: boom [redacted]"]);
  });
});
