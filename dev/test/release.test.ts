// dev/test/release.test.ts
// release.sh, tested the way it can be without building anything: only with --dry-run, and only on
// a scratch copy in a throwaway repository (tempRepo.ts), so its git checks read that repository
// and nothing it might write lands in the checkout. A fake `zig` first on PATH prints $ZIG_VERSION.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  copyFileSync(join(root, "release.sh"), join(repo.dir, "release.sh"));
  chmodSync(join(repo.dir, "release.sh"), 0o755);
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
  const r = spawnSync(join(repo.dir, "release.sh"), args, {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...repo.env, PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, ZIG_VERSION: zigVersion },
  });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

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
      "dev/check-skips.sh ediabasd",
      "dotnet test engine/Core.Tests",
      "dev/check-skips.sh census",
      "npm --prefix mac-mcp run test:dev",
      "dev/check-no-bmw-files.sh",
      "(cd ediabasd && zig build -Doptimize=ReleaseSafe)",
      "skills/install.sh --no-link",
      "dev/stage-install.sh --prefix release/stage",
      "release/stage/bin/ediabasd health",
      "git archive --format=tar.gz --prefix=bimmer-bridge-1.2.3/ -o release/bimmer-bridge-1.2.3.tar.gz HEAD",
      "Nothing was pushed, tagged or deployed",
    ])
      expect(r.out, step).toContain(step);
    expect(existsSync(join(repo.dir, "release")), "a dry run writes no release/").toBe(false);
  });

  it("--no-reference leaves out the .NET suites", () => {
    const r = release(["--dry-run", "--no-reference"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("dotnet test");
    expect(r.out).toContain("NOT a release");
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
