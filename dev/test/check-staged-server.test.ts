// dev/test/check-staged-server.test.ts
// dev/check-staged-server.mjs fails closed. It runs here only against FAKE prefixes under the system
// temp folder: a launcher that dies, and a stand-in MCP server (a few lines of node) that lacks a
// tool or answers bridge_health without the engine's lines. The real staged server is checked by
// release.sh and CI's "Release build" jobs, never built by a test.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(dirname(fileURLToPath(import.meta.url))), "check-staged-server.mjs");

const ALL_TOOLS = [
  "bridge_health",
  "bridge_logs_list",
  "bridge_logs_read",
  "ediabas_census",
  "ediabas_changes",
  "ediabas_describe",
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
  "ediabas_watch",
];
const GOOD_HEALTH = [
  "Mac server 9.8.7, started 2026-12-14 02:47:31; backend: native",
  "Engine: ediabasd-zig 9.8.7, libkline 0.1.0",
  "Frame gate: rule v2, list 5582f713aa89; Mac list 5582f713aa89.",
  "Job policy: engine version 8 (sha256 5248f2d593ea); Mac version 8 (sha256 5248f2d593ea).",
].join("\n");

let prefix = "";

beforeEach(() => {
  prefix = realpathSync(mkdtempSync(join(tmpdir(), "check-staged-")));
  mkdirSync(join(prefix, "bin"));
  mkdirSync(join(prefix, "libexec", "bimmer-bridge"), { recursive: true });
  writeFileSync(join(prefix, "libexec", "bimmer-bridge", "VERSION"), "9.8.7\n");
});

afterEach(() => {
  rmSync(prefix, { recursive: true, force: true });
});

function launcher(body: string) {
  const path = join(prefix, "bin", "bimmer-bridge-mcp");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A stand-in MCP server that answers with `tools` and a bridge_health of `healthText`. */
function fakeServer(tools: string[], healthText: string) {
  const server = join(prefix, "fake-server.mjs");
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
const tools = ${JSON.stringify(tools)};
const health = ${JSON.stringify(healthText)};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) } });
  else if (m.method === "tools/call" && m.params.name === "bridge_health") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: health }] } });
  else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "called " + m.params?.name } });
});
`,
  );
  launcher(`exec node "${server}"`);
}

function check() {
  const r = spawnSync(process.execPath, [script, prefix], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CHECK_STAGED_TIMEOUT_MS: "20000" } });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("dev/check-staged-server.mjs, on fake prefixes", () => {
  it("passes a server that has every tool and a matching health", () => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH);
    const r = check();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Engine: ediabasd-zig 9.8.7");
  });

  it("fails, with the server's stderr, when the server does not start", () => {
    launcher('echo "boom: no dist/index.js" >&2; exit 3');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain("exit 3");
    expect(r.out).toContain("boom: no dist/index.js");
  });

  it("fails naming a tool the server lacks", () => {
    fakeServer(ALL_TOOLS.filter((t) => t !== "ediabas_read_faults"), GOOD_HEALTH);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain("tools/list lacks ediabas_read_faults");
  });

  it.each([
    ["another engine version", GOOD_HEALTH.replace("ediabasd-zig 9.8.7", "ediabasd-zig 9.8.6"), "version 9.8.7"],
    ["a frame gate that differs", GOOD_HEALTH.replace("Mac list 5582f713aa89", "Mac list 000000000000"), "frame gate"],
    ["a policy the Mac could not load", GOOD_HEALTH.replace("Mac version 8 (sha256 5248f2d593ea)", "Mac could not be loaded, so every EDIABAS tool refuses"), "job policy"],
    ["a WARNING line", `${GOOD_HEALTH}\nWARNING: something`, "it warns: WARNING: something"],
  ])("fails on %s", (_what, text, said) => {
    fakeServer(ALL_TOOLS, text);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain(said);
  });

  it("is a usage error without a prefix, and fails on a folder that is not a staged tree", () => {
    expect(spawnSync(process.execPath, [script], { encoding: "utf8" }).status).toBe(2);
    const r = spawnSync(process.execPath, [script, join(prefix, "nope")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("is not a staged tree");
  });
});
