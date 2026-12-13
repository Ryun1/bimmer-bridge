// dev/test/startup.test.ts
// The MCP server's entry point (mac-mcp/src/index.ts), run as Claude runs it, but by Node from the
// source (dev/ts-resolve.mjs): with a HOME that is empty or relative it must not start, and must
// write nothing, unless every path it keeps files at is set absolutely (B6). Its stdin is closed at
// once, so a server that does start shuts down; no engine is started (that waits for a request).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));

let cwd: string | undefined;
const configs: string[] = [];
afterEach(() => {
  if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
  cwd = undefined;
  for (const c of configs.splice(0)) rmSync(c, { recursive: true, force: true });
});

/**
 * Runs the entry point in a fresh empty folder with only `env` and PATH set, and an empty
 * config.local.json of its own (EDIABAS_LOCAL_CONFIG), so the checkout's own file is never read.
 */
function start(env: Record<string, string>) {
  cwd = mkdtempSync(join(tmpdir(), "startup-"));
  const config = mkdtempSync(join(tmpdir(), "startup-config-"));
  configs.push(config);
  writeFileSync(join(config, "config.local.json"), "{}");
  const r = spawnSync(process.execPath, ["--import", join(repo, "dev/ts-resolve.mjs"), join(repo, "mac-mcp/src/index.ts")], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", EDIABAS_LOCAL_CONFIG: join(config, "config.local.json"), ...env },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stderr: r.stderr, left: readdirSync(cwd) };
}

describe("the server's start with a HOME that is not an absolute path", () => {
  it.each([["rel"], [""]])("HOME %j: one fatal line naming HOME and the settings, a non-zero exit, nothing written", (home) => {
    const r = start({ HOME: home });
    expect(r.status).toBe(1);
    const lines = r.stderr.split("\n").filter((l) => l.trim());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `[bimmer-bridge] fatal: HOME ${home === "" ? "is empty" : 'is "rel"'}, not an absolute path, so the paths this server keeps its files at would be relative to the folder it was started in: ` +
        "set EDIABAS_DATA_DIR, EDIABAS_AUDIT_LOG, EDIABAS_HISTORY_FILE and ediabasdConfig in config.local.json (or XDG_CONFIG_HOME) to absolute paths, or start it with HOME set. " +
        "Then restart Claude. The server did not start.",
    );
    expect(r.left).toEqual([]);
  });

  it("HOME \"rel\" with every path set absolutely: it starts as today", () => {
    const dir = mkdtempSync(join(tmpdir(), "startup-paths-"));
    try {
      const r = start({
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
