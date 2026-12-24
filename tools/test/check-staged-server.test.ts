// tools/test/check-staged-server.test.ts
// scripts/check-staged-server.mjs fails closed. It runs here only against FAKE prefixes under the system
// temp folder: a launcher that dies, and a stand-in MCP server (a few lines of node) that lacks a
// tool or answers bridge_health without the engine's lines. The real staged server is checked by
// release.sh and CI's "Release build" jobs, never built by a test.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "scripts", "check-staged-server.mjs");

// The tools a server without `obdReader` registers, from the list server/test/toolsList.test.ts pins.
const pinned = new URL("../../server/test/data/tools-list.json", import.meta.url);
const ALL_TOOLS = (JSON.parse(readFileSync(pinned, "utf8")) as { name: string }[]).map((t) => t.name).filter((n) => !n.startsWith("obd_"));
const GOOD_HEALTH = [
  "MCP server 9.8.7, started 2026-12-14 02:47:31; backend: native",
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

/**
 * A stand-in MCP server that answers with `tools` and a bridge_health of `healthText`. `o.stderr` is
 * written to its stderr first; `o.isError` marks the health answer an error; `o.silent` answers nothing.
 */
function fakeServer(tools: string[], healthText: string, o: { stderr?: string; isError?: boolean; silent?: boolean } = {}) {
  const server = join(prefix, "fake-server.mjs");
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
const tools = ${JSON.stringify(tools)};
const health = ${JSON.stringify(healthText)};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stderr.write(${JSON.stringify(o.stderr ?? "")});
if (${JSON.stringify(o.silent ?? false)}) setInterval(() => {}, 1000);
else createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) } });
  else if (m.method === "tools/call" && m.params.name === "bridge_health") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: health }], ...(${JSON.stringify(o.isError ?? false)} ? { isError: true } : {}) } });
  else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "called " + m.params?.name } });
});
`,
  );
  launcher(`exec node "${server}"`);
}

function check(limitMs = "20000") {
  const r = spawnSync(process.execPath, [script, prefix], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CHECK_STAGED_TIMEOUT_MS: limitMs } });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("scripts/check-staged-server.mjs, on fake prefixes", () => {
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

  it("requires every tool the server registers without obdReader, and no other", () => {
    fakeServer([], GOOD_HEALTH);
    const r = check();
    expect(r.status).toBe(1);
    const lacks = /tools\/list lacks (.+) \(it has: none\)/.exec(r.out);
    expect(lacks, r.out).not.toBeNull();
    expect(lacks![1]!.split(", ").sort()).toEqual([...ALL_TOOLS].sort());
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

  it.each([
    ["a version with more after it", GOOD_HEALTH.replace("ediabasd-zig 9.8.7,", "ediabasd-zig 9.8.7-dirty,")],
    ["a version with a fourth part", GOOD_HEALTH.replace("ediabasd-zig 9.8.7,", "ediabasd-zig 9.8.7.1,")],
    ["the version on a line that is not the engine's", GOOD_HEALTH.replace("Engine: ediabasd-zig 9.8.7,", "Engine: ediabasd-zig 1.0.0,").concat("\nNote: ediabasd-zig 9.8.7 was expected")],
  ])("fails on %s", (_what, text) => {
    fakeServer(ALL_TOOLS, text);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain("version 9.8.7");
  });

  it("fails when bridge_health answers with an error", () => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH, { isError: true });
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain("bridge_health answered with an error");
  });

  it.each([
    ["a policy file it could not read", "[bimmer-bridge] /x/policy/deny-reasons.json could not be read (ENOENT); refusals carry no reasons\n"],
    ["its own warning", "[bimmer-bridge] warning: job policy not loaded\n"],
  ])("fails when the server's stderr has %s", (_what, stderr) => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH, { stderr });
    const r = check();
    expect(r.status).toBe(1);
    expect(r.out).toContain(`the server's stderr says: ${stderr.trim()}`);
  });

  it("passes when only Node itself warns on stderr", () => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH, { stderr: "(node:4242) ExperimentalWarning: something is experimental\n(Use `node --trace-warnings ...` to show where the warning was created)\n" });
    const r = check();
    expect(r.status, r.out).toBe(0);
  });

  it("fails at its time limit when the server never answers, and removes its scratch folder", () => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH, { silent: true });
    const tmp = mkdtempSync(join(tmpdir(), "check-staged-tmp-"));
    try {
      const r = spawnSync(process.execPath, [script, prefix], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CHECK_STAGED_TIMEOUT_MS: "1500", TMPDIR: tmp } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("no answer within 1.5 s");
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(["SIGTERM", "SIGINT"] as const)("on %s it stops the server, removes its scratch folder and exits non-zero", async (signal) => {
    fakeServer(ALL_TOOLS, GOOD_HEALTH, { silent: true });
    const tmp = mkdtempSync(join(tmpdir(), "check-staged-tmp-"));
    try {
      const child = spawn(process.execPath, [script, prefix], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CHECK_STAGED_TIMEOUT_MS: "30000", TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      // Wait until its scratch folder exists (the server is starting), then signal it.
      for (let i = 0; i < 200 && readdirSync(tmp).length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(readdirSync(tmp).length).toBe(1);
      await new Promise((r) => setTimeout(r, 200));
      child.kill(signal);
      const code = await new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
      expect(code, err).not.toBe(0);
      expect(code).not.toBeNull();
      expect(err).toContain(signal);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("is a usage error without a prefix, and fails on a folder that is not a staged tree", () => {
    expect(spawnSync(process.execPath, [script], { encoding: "utf8" }).status).toBe(2);
    const r = spawnSync(process.execPath, [script, join(prefix, "nope")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("is not a staged tree");
  });
});
