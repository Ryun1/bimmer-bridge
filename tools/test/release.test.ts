// tools/test/release.test.ts
// scripts/release.sh, tested the way it can be without building anything: with --dry-run, stopping at its
// first suite, or once to its end with every tool and script it calls a stub, and only on
// a scratch copy in a throwaway repository (tempRepo.ts), so its git checks read that repository
// and nothing it might write lands in the checkout. A fake `zig` first on PATH prints $ZIG_VERSION.
// A fake `uname` beside it prints $FAKE_UNAME when that is set (the real one otherwise), and a fake
// `xcrun` finds swiftc unless $FAKE_XCRUN is "missing": the macOS-only helper step is tested on
// either system, and no test needs the Command Line Tools.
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
  /** Writes an executable stub into the scratch copy. */
  const stub = (path: string, body: string) => {
    repo.put(path, `#!/bin/sh\n${body}\n`);
    chmodSync(join(repo.dir, path), 0o755);
  };
  it("leaves ediabasd/zig-out, the engine the checkout's server is pinned to, as it was, and stages the engine it built", () => {
    for (const s of ["check-skips", "check-no-bmw-files", "check-public-tree"]) stub(`scripts/${s}.sh`, "exit 0");
    stub("skills/install.sh", "exit 0");
    // $2 is the stage, $4 the engine's prefix.
    stub("scripts/stage-install.sh", '[ "$1 $3" = "--prefix --engine-prefix" ] || exit 64\nmkdir -p "$2/bin" && cp "$4/bin/ediabasd" "$2/bin/ediabasd"');
    repo.put("scripts/check-staged-server.mjs", "");
    // --out release --name NAME
    stub("scripts/make-source-archive.sh", 'tar -czf "$2/$4.tar.gz" VERSION');
    writeFileSync(join(fakeBin, "npm"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fakeBin, "npm"), 0o755);
    // As zig does: an engine build installs into --prefix, or zig-out/ without one.
    writeFileSync(
      join(fakeBin, "zig"),
      `#!/bin/sh
if [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi
[ "$(basename "$PWD")" = ediabasd ] && [ "$2" = -Doptimize=ReleaseSafe ] || exit 0
to=zig-out
if [ "$3" = --prefix ]; then to="$4"; fi
mkdir -p "$to/bin"
cat > "$to/bin/ediabasd" <<'ENGINE'
#!/bin/sh
echo '{"engine": "ediabasd-zig", "version": "1.2.3", "kline": "0.1.0", "policyVersion": 1, "gate": {"matches": true, "ruleVersion": 1}}'
ENGINE
chmod 755 "$to/bin/ediabasd"
`,
    );
    repo.put("gate/build.zig", "");
    repo.put(".gitattributes", "/watch export-ignore\n");
    repo.put("ediabasd/zig-out/bin/ediabasd", "the pinned engine");
    const r = release(["--no-reference", "--allow-dirty"], "0.16.0", { FAKE_UNAME: "Linux" });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(repo.dir, "ediabasd/zig-out/bin/ediabasd"), "utf8")).toBe("the pinned engine");
    expect(readFileSync(join(repo.dir, "release/stage/bin/ediabasd"), "utf8")).toContain("ediabasd-zig");
    expect(r.out).toContain("ediabasd-zig 1.2.3");
  }, 30_000);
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
      `rm -rf ${repo.dir}/server/dist`,
      "(cd server && npm run build)",
      "(cd ediabasd && zig build -Doptimize=ReleaseSafe --prefix ../release/engine)",
      "skills/install.sh --no-link",
      "scripts/stage-install.sh --prefix release/stage --engine-prefix release/engine",
      "release/stage/bin/ediabasd health",
      "node scripts/check-staged-server.mjs release/stage",
      "scripts/make-source-archive.sh --out release --name bimmer-bridge-1.2.3",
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

  // The stage requires obd-ble/out/obd-ble on macOS (scripts/stage-install.sh), so the release builds it.
  it("on macOS, builds and checks the OBD helper after the engines and before the stage, without its Bluetooth checks", () => {
    const r = release(["--dry-run"], "0.16.0", { FAKE_UNAME: "Darwin", OBD_BLE_BT_TESTS: "1" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Checking swiftc");
    const helper = r.out.indexOf("+ OBD_BLE_BT_TESTS= obd-ble/test.sh");
    expect(helper, r.out).toBeGreaterThan(0);
    expect(helper).toBeGreaterThan(r.out.indexOf("+ (cd ediabasd && zig build -Doptimize=ReleaseSafe --prefix ../release/engine)"));
    expect(helper).toBeLessThan(r.out.indexOf("+ scripts/stage-install.sh --prefix release/stage"));
    // The one line that runs the helper's script empties the variable that turns its Bluetooth checks on.
    expect(r.out.match(/obd-ble\/(test|build)\.sh/g)).toEqual(["obd-ble/test.sh"]);
  });

  it("on Linux, where the helper is neither built nor staged, there is no helper step and no swiftc check", () => {
    const r = release(["--dry-run"], "0.16.0", { FAKE_UNAME: "Linux", FAKE_XCRUN: "missing" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("obd-ble/test.sh");
    expect(r.out).not.toContain("swiftc");
    expect(r.out).toContain("scripts/stage-install.sh --prefix release/stage");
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

  it("--no-build on macOS builds no helper and needs no swiftc", () => {
    const r = release(["--dry-run", "--no-build"], "0.16.0", { FAKE_UNAME: "Darwin", FAKE_XCRUN: "missing" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("obd-ble/test.sh");
    expect(r.out).not.toContain("swiftc");
  });

  it("--skip-dotnet is gone: an unknown argument", () => {
    const r = release(["--dry-run", "--skip-dotnet"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("unknown argument --skip-dotnet");
  });
});
