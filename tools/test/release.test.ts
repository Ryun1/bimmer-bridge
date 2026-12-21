// tools/test/release.test.ts
// scripts/release.sh, tested the way it can be without building anything: only with --dry-run, and only on
// a scratch copy in a throwaway repository (tempRepo.ts), so its git checks read that repository
// and nothing it might write lands in the checkout. A fake `zig` first on PATH prints $ZIG_VERSION.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.js";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

let repo: TempRepo;
let fakeBin = "";

function versions(v: string) {
  repo.put("VERSION", `${v}\n`);
  repo.put("mac-mcp/package.json", JSON.stringify({ name: "bimmer-bridge-mcp", version: v }));
  repo.put("mac-mcp/package-lock.json", JSON.stringify({ name: "bimmer-bridge-mcp", version: v, lockfileVersion: 3, packages: { "": { name: "bimmer-bridge-mcp", version: v } } }));
}

beforeEach(() => {
  repo = makeTempRepo("release-sh-");
  mkdirSync(join(repo.dir, "scripts"));
  copyFileSync(join(root, "scripts", "release.sh"), join(repo.dir, "scripts", "release.sh"));
  chmodSync(join(repo.dir, "scripts", "release.sh"), 0o755);
  versions("1.2.3");
  repo.put("kline/src/root.zig", 'pub const version = "0.1.0";\n');
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "scratch");
  fakeBin = join(repo.dir, "..", `${repo.dir.split("/").pop()}-bin`);
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "zig"), '#!/bin/sh\nif [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi\necho "fake zig: $*" >&2\nexit 9\n');
  chmodSync(join(fakeBin, "zig"), 0o755);
});

afterEach(() => {
  rmSync(repo.dir, { recursive: true, force: true });
  rmSync(fakeBin, { recursive: true, force: true });
});

function release(args: string[], zigVersion = "0.16.0") {
  const r = spawnSync(join(repo.dir, "scripts", "release.sh"), args, {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...repo.env, PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, ZIG_VERSION: zigVersion },
  });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** The scratch copy's release.sh with its first suite line replaced by `line`, committed (the tree stays clean). */
function withFirstSuite(line: string) {
  const path = join(repo.dir, "scripts", "release.sh");
  const text = readFileSync(path, "utf8");
  const first = 'suite kline "(cd kline && zig build test --summary all)"';
  expect(text).toContain(first);
  writeFileSync(path, text.replace(first, line));
  repo.git("commit", "-q", "-am", "a failing first suite");
}

describe("release.sh on a scratch copy, stopping at its first suite (nothing is built)", () => {
  it("a suite line of two commands whose first fails fails the suite", () => {
    withFirstSuite('suite kline "false; echo after-the-failure"');
    const r = release([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("the kline suite failed");
    expect(r.out).not.toMatch(/^after-the-failure$/m);
  });
  it("so does a run_line of two commands", () => {
    withFirstSuite('run_line "false; echo after-the-failure"');
    const r = release([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("FAILED: false; echo after-the-failure");
    expect(r.out).not.toMatch(/^after-the-failure$/m);
  });
});

describe("release.sh --dry-run", () => {
  it("exits 0 on a clean tree and prints every step, running none", () => {
    const r = release(["--dry-run"]);
    expect(r.status, r.out).toBe(0);
    for (const step of [
      "Checking versions",
      "Checking the git tree",
      "Checking Zig",
      "libkline 0.1.0",
      "(cd kline && zig build test --summary all)",
      "(cd ediabasd && zig build test -Drequire_test_ecu=true --summary all)",
      "scripts/check-skips.sh ediabasd",
      "dotnet test reference/engine/Core.Tests",
      "scripts/check-skips.sh census",
      "(cd mac-mcp && npm ci --ignore-scripts)",
      'HOME="$PWD/release/home" npm --prefix mac-mcp test',
      "npm --prefix mac-mcp run test:tools",
      "scripts/check-no-bmw-files.sh",
      "scripts/check-public-tree.sh",
      `rm -rf ${repo.dir}/mac-mcp/dist`,
      "(cd mac-mcp && npm run build)",
      "(cd ediabasd && zig build -Doptimize=ReleaseSafe)",
      "skills/install.sh --no-link",
      "scripts/stage-install.sh --prefix release/stage",
      "release/stage/bin/ediabasd health",
      "node scripts/check-staged-server.mjs release/stage",
      "scripts/make-source-archive.sh --out release --name bimmer-bridge-1.2.3",
      "Nothing was pushed, tagged or deployed",
    ])
      expect(r.out, step).toContain(step);
    expect(existsSync(join(repo.dir, "release")), "a dry run writes no release/").toBe(false);
  });

  it("builds the replay engine and the fixture SGBDs before the tools suite, whose MCP session test skips without them (pin: 0)", () => {
    const r = release(["--dry-run"]);
    expect(r.status, r.out).toBe(0);
    const build = r.out.indexOf("+ (cd ediabasd && zig build replay fixtures -Drequire_test_ecu=true)");
    expect(build, r.out).toBeGreaterThan(0);
    expect(build).toBeLessThan(r.out.indexOf("+ npm --prefix mac-mcp run test:tools"));
  });

  it("--no-reference leaves out the .NET suites", () => {
    const r = release(["--dry-run", "--no-reference"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("dotnet test");
    expect(r.out).toContain("NOT a release");
    // A run that is not a release writes no file named like one.
    expect(r.out).toContain("scripts/make-source-archive.sh --out release --name bimmer-bridge-1.2.3-not-a-release");
  });

  it("--allow-dirty on a dirty tree names its archive as not a release too", () => {
    repo.put("VERSION", "1.2.3 \n");
    const r = release(["--dry-run", "--allow-dirty"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("scripts/make-source-archive.sh --out release --name bimmer-bridge-1.2.3-not-a-release");
  });

  it("with VERSION changed, exits 1 and names each file that differs", () => {
    repo.put("VERSION", "1.2.4\n");
    repo.git("commit", "-q", "-am", "bump VERSION alone");
    const r = release(["--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/mac-mcp\/package\.json\s+1\.2\.3\s+<-- differs from VERSION \(1\.2\.4\)/);
    expect(r.out).toMatch(/mac-mcp\/package-lock\.json\s+1\.2\.3\s+<-- differs/);
  });

  it("with another Zig on PATH, exits 1 and names the version it found", () => {
    const r = release(["--dry-run"], "0.17.0");
    expect(r.status).toBe(1);
    expect(r.out).toContain("zig is 0.17.0; the release needs 0.16.0");
  });

  it("a tree with uncommitted changes is a dry run that would stop", () => {
    repo.put("VERSION", "1.2.3 \n");
    const r = release(["--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("a real run stops here");
  });

  it("--skip-dotnet is gone: an unknown argument", () => {
    const r = release(["--dry-run", "--skip-dotnet"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("unknown argument --skip-dotnet");
  });
});
