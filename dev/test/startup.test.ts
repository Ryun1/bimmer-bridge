// dev/test/startup.test.ts
// The MCP server's entry point (mac-mcp/src/index.ts), run as Claude runs it, but by Node from the
// source (dev/ts-resolve.mjs): with a HOME that is empty or relative it must not start, and must
// write nothing, unless every path it keeps files at is set absolutely (B6). Its stdin is closed at
// once, so a server that does start shuts down; no engine is started (that waits for a request).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));

let cwd: string | undefined;
afterEach(() => {
  if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
  cwd = undefined;
});

/** Runs the entry point in a fresh empty folder with only `env` (and PATH) set. */
function start(env: Record<string, string>) {
  cwd = mkdtempSync(join(tmpdir(), "startup-"));
  const r = spawnSync(process.execPath, ["--import", join(repo, "dev/ts-resolve.mjs"), join(repo, "mac-mcp/src/index.ts")], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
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
    expect(lines[0]).toMatch(/^\[bimmer-bridge\] fatal: HOME (is empty|is "rel"), not an absolute path, .* Set EDIABAS_DATA_DIR, EDIABAS_AUDIT_LOG and EDIABAS_HISTORY_FILE to absolute paths .* The server did not start\.$/);
    expect(r.left).toEqual([]);
  });

  it("HOME \"rel\" with every path set absolutely: it starts as today", () => {
    const dir = mkdtempSync(join(tmpdir(), "startup-paths-"));
    try {
      const r = start({ HOME: "rel", EDIABAS_DATA_DIR: join(dir, "data"), EDIABAS_AUDIT_LOG: join(dir, "audit.log"), EDIABAS_HISTORY_FILE: join(dir, "last-reads.json") });
      expect(r.stderr).toContain("started (stdio)");
      expect(r.stderr).not.toContain("fatal");
      expect(r.status).toBe(0);
      expect(r.left).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
