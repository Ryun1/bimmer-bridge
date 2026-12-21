// tools/test/startup.test.ts
// The MCP server's entry point (mac-mcp/src/index.ts), run as Claude runs it, but by Node from the
// source (tools/ts-resolve.mjs): with a HOME that is empty or relative it must not start, and must
// write nothing, unless every path it keeps files at is set absolutely (B6). Its stdin is closed at
// once, so a server that does start shuts down; no engine is started (that waits for a request).
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/**
 * How long one start may take before it is killed (SIGKILL): Node loading the server from source
 * takes a few seconds, far more on a loaded machine. Each test's own limit is above it, so a slow
 * start fails on its assertions with the child already gone, never on vitest's 5 s default.
 */
const START_LIMIT_MS = 60_000;
const TEST_LIMIT_MS = START_LIMIT_MS + 15_000;

let cwd: string | undefined;
const configs: string[] = [];
/** Children not yet seen to exit: killed after each test, so none outlives it. */
const running = new Set<ChildProcess>();
afterEach(() => {
  for (const c of running) c.kill("SIGKILL");
  running.clear();
  if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
  cwd = undefined;
  for (const c of configs.splice(0)) rmSync(c, { recursive: true, force: true });
});

/**
 * Runs the entry point in a fresh empty folder with only `env` and PATH set, and an empty
 * config.local.json of its own (EDIABAS_LOCAL_CONFIG), so the checkout's own file is never read.
 */
async function start(env: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "startup-"));
  cwd = folder;
  const config = mkdtempSync(join(tmpdir(), "startup-config-"));
  configs.push(config);
  writeFileSync(join(config, "config.local.json"), "{}");
  // Not spawnSync: it would block vitest's own timers for as long as the start takes.
  const child = spawn(process.execPath, ["--import", join(repo, "tools/ts-resolve.mjs"), join(repo, "mac-mcp/src/index.ts")], {
    cwd: folder,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", EDIABAS_LOCAL_CONFIG: join(config, "config.local.json"), ...env },
    stdio: ["pipe", "ignore", "pipe"],
  });
  running.add(child);
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => (stderr += d));
  // Closed at once, as before: a server that does start shuts down.
  child.stdin!.end();
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    child.kill("SIGKILL");
  }, START_LIMIT_MS);
  const [status] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
  clearTimeout(timer);
  running.delete(child);
  expect(killed, `the server did not exit within ${START_LIMIT_MS / 1000} s; stderr: ${stderr}`).toBe(false);
  return { status, stderr, left: readdirSync(folder), settings: join(config, "config.local.json") };
}

describe("the server's start with a HOME that is not an absolute path", () => {
  it.each([["rel"], [""]])("HOME %j: one fatal line naming HOME and the settings, a non-zero exit, nothing written", { timeout: TEST_LIMIT_MS }, async (home) => {
    const r = await start({ HOME: home });
    expect(r.status).toBe(1);
    const lines = r.stderr.split("\n").filter((l) => l.trim());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `[bimmer-bridge] fatal: HOME ${home === "" ? "is empty" : 'is "rel"'}, not an absolute path, so the paths this server keeps its files at would be relative to the folder it was started in: ` +
        // The settings file is named by its path: EDIABAS_LOCAL_CONFIG named it.
        `set EDIABAS_DATA_DIR, EDIABAS_AUDIT_LOG, EDIABAS_HISTORY_FILE and ediabasdConfig in ${r.settings} (or XDG_CONFIG_HOME) to absolute paths, or start it with HOME set. ` +
        "Then restart Claude. The server did not start.",
    );
    expect(r.left).toEqual([]);
  });

  it("HOME \"rel\" with every path set absolutely: it starts as today", { timeout: TEST_LIMIT_MS }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "startup-paths-"));
    try {
      const r = await start({
        HOME: "rel",
        EDIABAS_DATA_DIR: join(dir, "data"),
        EDIABAS_AUDIT_LOG: join(dir, "audit.log"),
        EDIABAS_HISTORY_FILE: join(dir, "last-reads.json"),
        XDG_CONFIG_HOME: join(dir, "xdg"),
      });
      expect(r.stderr).toContain("started (stdio)");
      expect(r.stderr).not.toContain("fatal");
      expect(r.status).toBe(0);
      expect(r.left).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the first start of an installed bridge (task 10): no settings file and no engine config yet", () => {
  it("starts on the defaults and says what to create, and where", { timeout: TEST_LIMIT_MS }, async () => {
    const home = mkdtempSync(join(tmpdir(), "startup-home-"));
    try {
      const bridge = join(home, ".config", "bimmer-bridge", "bridge.json");
      const r = await start({ HOME: home, EDIABAS_LOCAL_CONFIG: bridge });
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("started (stdio)");
      expect(r.stderr).not.toContain("fatal");
      expect(r.stderr).toContain(
        `[bimmer-bridge] settings: no file at ${bridge}, so every setting has its default. To change one, create that file as one JSON object (config.local.example.json lists the keys).`,
      );
      expect(r.stderr).toContain(
        `[bimmer-bridge] engine config: no file at ${join(home, ".config", "bimmer-bridge", "config.json")}: the engine cannot start until it exists. Create it with at least "ecuPath", the folder of the SGBD files, and "stateDir", an absolute folder for its latch and audit log (every car tool refuses without it).`,
      );
      expect(r.left).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
