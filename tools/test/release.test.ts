// tools/test/release.test.ts
// scripts/release.sh, tested the way it can be without building anything: with --dry-run, stopping at its
// first suite, or once to its end with every tool and script it calls a stub, and only on
// a scratch copy in a throwaway repository (tempRepo.ts), so its git checks read that repository
// and nothing it might write lands in the checkout. A fake `zig` first on PATH prints $ZIG_VERSION.
// A fake `uname` beside it prints $FAKE_UNAME when that is set (the real one otherwise), and a fake
// `xcrun` finds swiftc unless $FAKE_XCRUN is "missing": the macOS-only helper step is tested on
// either system, and no test needs the Command Line Tools.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.js";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

let repo: TempRepo;
let fakeBin = "";

function versions(v: string) {
  repo.put("VERSION", `${v}\n`);
  repo.put("server/package.json", JSON.stringify({ name: "bimmer-bridge-mcp", version: v }));
  repo.put("server/package-lock.json", JSON.stringify({ name: "bimmer-bridge-mcp", version: v, lockfileVersion: 3, packages: { "": { name: "bimmer-bridge-mcp", version: v } } }));
}

beforeEach(() => {
  repo = makeTempRepo("release-sh-");
  mkdirSync(join(repo.dir, "scripts"));
  copyFileSync(join(root, "scripts", "release.sh"), join(repo.dir, "scripts", "release.sh"));
  chmodSync(join(repo.dir, "scripts", "release.sh"), 0o755);
  copyFileSync(join(root, "scripts", "zig-pin.json"), join(repo.dir, "scripts", "zig-pin.json"));
  versions("1.2.3");
  repo.put("kline/src/core.zig", 'pub const version = "0.1.0";\n');
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "scratch");
  fakeBin = join(repo.dir, "..", `${repo.dir.split("/").pop()}-bin`);
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "zig"), '#!/bin/sh\nif [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi\necho "fake zig: $*" >&2\nexit 9\n');
  chmodSync(join(fakeBin, "zig"), 0o755);
  writeFileSync(join(fakeBin, "uname"), '#!/bin/sh\nif [ -n "$FAKE_UNAME" ]; then echo "$FAKE_UNAME"; exit 0; fi\nexec /usr/bin/uname "$@"\n');
  chmodSync(join(fakeBin, "uname"), 0o755);
  writeFileSync(join(fakeBin, "xcrun"), '#!/bin/sh\nif [ "$FAKE_XCRUN" = missing ]; then echo "xcrun: error: unable to find utility \\"swiftc\\", not a developer tool or in PATH" >&2; exit 72; fi\necho /usr/bin/swiftc\n');
  chmodSync(join(fakeBin, "xcrun"), 0o755);
});

afterEach(() => {
  rmSync(repo.dir, { recursive: true, force: true });
  rmSync(fakeBin, { recursive: true, force: true });
});

function release(args: string[], zigVersion = "0.16.0", extraEnv: Record<string, string> = {}) {
  const r = spawnSync(join(repo.dir, "scripts", "release.sh"), args, {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...repo.env, PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`, ZIG_VERSION: zigVersion, ...extraEnv },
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

describe("release.sh on a scratch copy, run to its end with every tool it calls a stub", () => {
  const CALLS = "calls.log";
  /** An executable stub in the scratch copy, which logs its call to $CALLS first. */
  const stub = (path: string, body: string) => {
    repo.put(path, `#!/bin/sh\necho "${path} $*" >> ${CALLS}\n${body}\n`);
    chmodSync(join(repo.dir, path), 0o755);
  };
  const calls = () => readFileSync(join(repo.dir, CALLS), "utf8").trim().split("\n");
  const inOut = (...path: string[]) => join(repo.dir, "release", ...path);
  /** The files (not folders) of a folder of release/. */
  const files = (...path: string[]) => readdirSync(inOut(...path), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
  const shaOf = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const MACOS = { FAKE_UNAME: "Darwin", OBD_BLE_BT_TESTS: "1" };
  const LINUX = { FAKE_UNAME: "Linux" };

  beforeEach(() => {
    for (const s of ["check-skips", "check-no-bmw-files", "check-public-tree"]) repo.put(`scripts/${s}.sh`, "#!/bin/sh\nexit 0\n");
    for (const s of ["check-skips", "check-no-bmw-files", "check-public-tree"]) chmodSync(join(repo.dir, `scripts/${s}.sh`), 0o755);
    // Each writes what the real one writes: --out is $2, or $4 after make-tarball.sh's --source.
    stub("scripts/make-source-archive.sh", 'mkdir -p "$2" && tar -czf "$2/bimmer-bridge-1.2.3.tar.gz" VERSION');
    stub("scripts/make-tarball.sh", 'if [ -n "$TARBALL_FAILS" ]; then echo "make-tarball.sh: no" >&2; exit 1; fi\n[ "$1 $3" = "--source --out" ] && [ -f "$2" ] || exit 64\ncase "$FAKE_UNAME" in Darwin) os=macos ;; *) os=linux ;; esac\necho "the tarball" > "$4/bimmer-bridge-1.2.3-$os-aarch64.tar.gz"');
    stub("scripts/make-skill-files.sh", 'mkdir -p "$2" && echo "a skill" > "$2/one.skill"');
    stub("obd-ble/test.sh", `echo "OBD_BLE_BT_TESTS=[$OBD_BLE_BT_TESTS]" >> ${CALLS}`);
    repo.put("gate/build.zig", "");
    repo.put(".gitattributes", "/watch export-ignore\n");
    repo.put(".gitignore", `zig-out/\ndist/\nrelease/\n${CALLS}\n`);
    // release.sh takes Homebrew's .NET 10 before the PATH's; here the stub must be the one it finds.
    const script = join(repo.dir, "scripts/release.sh");
    writeFileSync(script, readFileSync(script, "utf8").replaceAll("/opt/homebrew/opt/dotnet@10", "/nonexistent/dotnet@10"));
    repo.put("ediabasd/build.zig", "");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "stubs");
    for (const [tool, body] of [
      ["npm", "exit 0"],
      ["dotnet", 'if [ "$1" = --version ]; then echo 10.0.100; fi'],
      // As zig does: a build with no step installs into zig-out/.
      ["zig", 'if [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi\ncase "$2" in test | replay) exit 0 ;; esac\nmkdir -p zig-out/bin && echo "another engine" > zig-out/bin/ediabasd'],
    ] as const) {
      writeFileSync(join(fakeBin, tool), `#!/bin/sh\n${body}\n`);
      chmodSync(join(fakeBin, tool), 0o755);
    }
    // The checkout's own build, which its Claude may run.
    repo.put("ediabasd/zig-out/bin/ediabasd", "the pinned engine");
    repo.put("server/dist/index.js", "the live server");
  });

  it("a release: the three scripts of the release workflow, in order, into release/, with the checksums of what they wrote", () => {
    const r = release([], "0.16.0", MACOS);
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual([
      "obd-ble/test.sh ",
      "OBD_BLE_BT_TESTS=[]",
      "scripts/make-source-archive.sh --out release",
      "scripts/make-tarball.sh --source release/bimmer-bridge-1.2.3.tar.gz --out release",
      "scripts/make-skill-files.sh --out release",
    ]);
    const archive = shaOf(inOut("bimmer-bridge-1.2.3.tar.gz"));
    expect(readFileSync(inOut("bimmer-bridge-1.2.3.tar.gz.sha256"), "utf8")).toBe(`${archive}\n`);
    expect(files()).toEqual(["bimmer-bridge-1.2.3-macos-aarch64.tar.gz", "bimmer-bridge-1.2.3.tar.gz", "bimmer-bridge-1.2.3.tar.gz.sha256", "one.skill"]);
    for (const sha of [archive, shaOf(inOut("bimmer-bridge-1.2.3-macos-aarch64.tar.gz")), shaOf(inOut("one.skill"))]) expect(r.out).toContain(sha);
    expect(r.out).toContain("It is a check, not an asset");
    expect(r.out).toContain("Release 1.2.3 built and tested.");
    expect(r.out).not.toContain("NOT a release");
    expect(r.out).toContain("Nothing was pushed, tagged or deployed.");
  }, 30_000);

  it("leaves the checkout's own build as it was: ediabasd/zig-out, the engine its server is pinned to, and server/dist", () => {
    const r = release([], "0.16.0", LINUX);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(repo.dir, "ediabasd/zig-out/bin/ediabasd"), "utf8")).toBe("the pinned engine");
    expect(readFileSync(join(repo.dir, "server/dist/index.js"), "utf8")).toBe("the live server");
    expect(calls().join("\n")).not.toContain("obd-ble");
    expect(r.out).not.toContain("not an asset");
  }, 30_000);

  it.each<[string, string[], () => void]>([
    ["--no-reference", ["--no-reference"], () => {}],
    ["--allow-dirty on a dirty tree", ["--allow-dirty"], () => repo.put("server/new.ts", "")],
  ])("a run that is not a release (%s) writes into release/not-a-release/ only", (_what, args, change) => {
    change();
    repo.put("release/bimmer-bridge-1.2.3.tar.gz", "an earlier release's");
    const r = release(args, "0.16.0", LINUX);
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual([
      "scripts/make-source-archive.sh --out release/not-a-release",
      "scripts/make-tarball.sh --source release/not-a-release/bimmer-bridge-1.2.3.tar.gz --out release/not-a-release",
      "scripts/make-skill-files.sh --out release/not-a-release",
    ]);
    expect(files()).toEqual(["bimmer-bridge-1.2.3.tar.gz"]);
    expect(readFileSync(inOut("bimmer-bridge-1.2.3.tar.gz"), "utf8")).toBe("an earlier release's");
    expect(files("not-a-release")).toHaveLength(4);
    expect(r.out).toContain("this is NOT a release:");
    expect(r.out).not.toContain("built and tested");
  }, 30_000);

  it("a failing make-tarball.sh fails the run: no summary, no checksum, and nothing left of an earlier run", () => {
    const earlier = ["bimmer-bridge-1.2.3.tar.gz", "bimmer-bridge-1.2.3.tar.gz.sha256", "bimmer-bridge-1.2.3-linux-aarch64.tar.gz", "old.skill"];
    for (const f of [...earlier, "bimmer-bridge-1.2.2.tar.gz", "notes.txt"]) repo.put(`release/${f}`, "earlier");
    const r = release([], "0.16.0", { ...LINUX, TARBALL_FAILS: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("FAILED: scripts/make-tarball.sh");
    expect(r.out).not.toMatch(/built and tested|Checks passed|SHA-256:/);
    expect(calls().join("\n")).not.toContain("make-skill-files");
    // This run's archive, and what is not of this version's output.
    expect(files()).toEqual(["bimmer-bridge-1.2.2.tar.gz", "bimmer-bridge-1.2.3.tar.gz", "notes.txt"]);
    expect(readFileSync(inOut("bimmer-bridge-1.2.3.tar.gz"), "utf8")).not.toBe("earlier");
  }, 30_000);

  it("a failing suite leaves nothing of an earlier run either", () => {
    repo.put("release/bimmer-bridge-1.2.3.tar.gz", "earlier");
    writeFileSync(join(fakeBin, "npm"), "#!/bin/sh\nexit 1\n");
    expect(release([], "0.16.0", LINUX).status).toBe(1);
    expect(files()).toEqual([]);
  }, 30_000);

  it("--no-build runs none of them, touches no earlier output and lists no skill file", () => {
    repo.put("release/old.skill", "earlier");
    const r = release(["--no-build"], "0.16.0", MACOS);
    expect(r.status, r.out).toBe(0);
    expect(existsSync(join(repo.dir, CALLS))).toBe(false);
    expect(files()).toEqual(["old.skill"]);
    expect(r.out).not.toContain(".skill");
    expect(r.out).toContain("this is NOT a release: --no-build.");
  }, 30_000);
});

describe("release.sh and .github/workflows/release.yml", () => {
  it("make their files with the same three scripts", () => {
    const makers = (path: string) => {
      const code = readFileSync(join(root, path), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      return [...new Set([...code.matchAll(/(?:run:|run) (scripts\/make-[\w-]+\.sh) /g)].map((m) => m[1]))].sort();
    };
    const three = ["scripts/make-skill-files.sh", "scripts/make-source-archive.sh", "scripts/make-tarball.sh"];
    expect(makers("scripts/release.sh")).toEqual(three);
    expect(makers(".github/workflows/release.yml")).toEqual(three);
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
      "(cd server && npm ci --ignore-scripts)",
      'HOME="$PWD/release/home" npm --prefix server test',
      "npm --prefix server run test:tools",
      "scripts/check-no-bmw-files.sh",
      "scripts/check-public-tree.sh",
      "rm -f release/bimmer-bridge-1.2.3.tar.gz release/bimmer-bridge-1.2.3.tar.gz.sha256 release/bimmer-bridge-1.2.3-*.tar.gz release/*.skill",
      "scripts/make-source-archive.sh --out release",
      "scripts/make-tarball.sh --source release/bimmer-bridge-1.2.3.tar.gz --out release",
      "scripts/make-skill-files.sh --out release",
      "Nothing was pushed, tagged or deployed",
    ])
      expect(r.out, step).toContain(step);
    expect(existsSync(join(repo.dir, "release")), "a dry run writes no release/").toBe(false);
  }, 30_000);

  it("builds the replay engine and the fixture SGBDs before the tools suite, whose MCP session test skips without them (pin: 0)", () => {
    const r = release(["--dry-run"]);
    expect(r.status, r.out).toBe(0);
    const build = r.out.indexOf("+ (cd ediabasd && zig build replay fixtures -Drequire_test_ecu=true)");
    expect(build, r.out).toBeGreaterThan(0);
    expect(build).toBeLessThan(r.out.indexOf("+ npm --prefix server run test:tools"));
  });

  it("--no-reference leaves out the .NET suites", () => {
    const r = release(["--dry-run", "--no-reference"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("dotnet test");
    expect(r.out).toContain("NOT a release");
    expect(r.out).toContain("scripts/make-source-archive.sh --out release/not-a-release\n");
  });

  it("--allow-dirty on a dirty tree is not a release either, and says that the archive and the tarball are HEAD's", () => {
    repo.put("VERSION", "1.2.3 \n");
    const r = release(["--dry-run", "--allow-dirty"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("scripts/make-source-archive.sh --out release/not-a-release\n");
    expect(r.out).toContain("the suites and the skill files hold these changes; the archive, and so the tarball built from it, is HEAD without them");
  });

  it("with VERSION changed, exits 1 and names each file that differs", () => {
    repo.put("VERSION", "1.2.4\n");
    repo.git("commit", "-q", "-am", "bump VERSION alone");
    const r = release(["--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/server\/package\.json\s+1\.2\.3\s+<-- differs from VERSION \(1\.2\.4\)/);
    expect(r.out).toMatch(/server\/package-lock\.json\s+1\.2\.3\s+<-- differs/);
  });

  it("with another Zig on PATH, exits 1 and names the version it found", () => {
    const r = release(["--dry-run"], "0.17.0");
    expect(r.status).toBe(1);
    expect(r.out).toContain("zig is 0.17.0; the release needs 0.16.0");
  });

  it("takes the Zig version from scripts/zig-pin.json, and stops, dry run or not, when that has none", () => {
    const pin = readFileSync(join(repo.dir, "scripts/zig-pin.json"), "utf8");
    repo.put("scripts/zig-pin.json", pin.replace('"version": "0.16.0"', '"version": "0.99.0"'));
    repo.git("commit", "-q", "-am", "another pin");
    const other = release(["--dry-run"]);
    expect(other.status).toBe(1);
    expect(other.out).toContain("zig is 0.16.0; the release needs 0.99.0");
    repo.put("scripts/zig-pin.json", "{}\n");
    repo.git("commit", "-q", "-am", "no pin");
    for (const args of [["--dry-run"], []]) {
      const r = release(args);
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAILED: could not read the Zig version from scripts/zig-pin.json");
    }
  });

  it("a tree with uncommitted changes is a dry run that would stop", () => {
    repo.put("VERSION", "1.2.3 \n");
    const r = release(["--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("a real run stops here");
  });

  // make-tarball.sh only builds the helper; obd-ble/test.sh holds it to its contract.
  it("on macOS, checks the OBD helper after the suites and before anything is made, without its Bluetooth checks", () => {
    const r = release(["--dry-run"], "0.16.0", { FAKE_UNAME: "Darwin", OBD_BLE_BT_TESTS: "1" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Checking swiftc");
    const helper = r.out.indexOf("+ OBD_BLE_BT_TESTS= obd-ble/test.sh");
    expect(helper, r.out).toBeGreaterThan(0);
    expect(helper).toBeGreaterThan(r.out.indexOf("+ scripts/check-public-tree.sh"));
    expect(helper).toBeLessThan(r.out.indexOf("+ scripts/make-source-archive.sh"));
    // The one line that runs the helper's script empties the variable that turns its Bluetooth checks on.
    expect(r.out.match(/obd-ble\/(test|build)\.sh/g)).toEqual(["obd-ble/test.sh"]);
  });

  it("on Linux, where there is no helper, there is no helper step and no swiftc check", () => {
    const r = release(["--dry-run"], "0.16.0", { FAKE_UNAME: "Linux", FAKE_XCRUN: "missing" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("obd-ble/test.sh");
    expect(r.out).not.toContain("swiftc");
    expect(r.out).toContain("scripts/make-tarball.sh --source release/bimmer-bridge-1.2.3.tar.gz --out release");
  });

  it("on macOS without swiftc, a dry run would stop, and names the Command Line Tools", () => {
    const r = release(["--dry-run"], "0.16.0", { FAKE_UNAME: "Darwin", FAKE_XCRUN: "missing" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("swiftc not found: the OBD helper (obd-ble/) needs it on macOS (xcode-select --install)");
    expect(r.out).toContain('unable to find utility "swiftc"');
    expect(r.out).toContain("a real run stops here");
  });

  it("on macOS without swiftc, a real run stops before any suite", () => {
    const r = release([], "0.16.0", { FAKE_UNAME: "Darwin", FAKE_XCRUN: "missing" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("FAILED: swiftc not found: the OBD helper (obd-ble/) needs it on macOS (xcode-select --install)");
    expect(r.out).not.toContain("Zig suites");
    expect(existsSync(join(repo.dir, "release")), "nothing was written").toBe(false);
  });

  it("--no-build on macOS checks no helper and needs no swiftc", () => {
    const r = release(["--dry-run", "--no-build"], "0.16.0", { FAKE_UNAME: "Darwin", FAKE_XCRUN: "missing" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("obd-ble/test.sh");
    expect(r.out).not.toContain("swiftc");
  });

  it("--help prints the whole header and no code", () => {
    const r = release(["--help"]);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^One command for a release/);
    expect(r.out.trimEnd()).toMatch(/is not part of this release\.$/);
    expect(r.out).toContain("the archive, and so the tarball, is HEAD");
  });

  it("--skip-dotnet is gone: an unknown argument", () => {
    const r = release(["--dry-run", "--skip-dotnet"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("unknown argument --skip-dotnet");
  });
});
