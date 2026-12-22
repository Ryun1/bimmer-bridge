import { spawn as spawnAsync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.js";

// The scripts run from a copy in a temp tree ({tmp}/scripts/..., {tmp}/reference/...), so their `repo`
// is the temp tree and nothing in the real checkout is built. A stub `zig` first on PATH logs "{dir}: {args}" to $ZIG_LOG,
// prints $ZIG_VERSION for `version`, and for `build`: in ediabasd/ writes zig-out/bin/ediabasd
// (unless $ZIG_NO_BINARY), then exits $ZIG_EXIT (default 0), or $ZIG_EXIT_EDIABASD there. A stub
// `npm` logs "{dir}: npm {args}" to $NPM_LOG and builds nothing: `npm ci` first removes the
// node_modules/ in its folder, as the real one does, then makes one that says it is new; the
// other steps want that one there. `npm run build` writes into dist/ as tsc does, without clearing it.
// The step $NPM_FAIL names (ci, typecheck, test, build) fails, the build after it has written; with
// $NPM_SIGNAL the build then sends that signal to the script and to itself; with $NPM_SIGNAL_SCRIPT
// it sends it to the script alone, and writes into dist/ once more a second later. A stub `uname` prints
// $UNAME_S (Linux when unset), so the macOS-only step, the obd-ble helper, runs only where a test
// asks for Darwin: there a stub obd-ble/test.sh logs "obd-ble: test.sh" to $ZIG_LOG (with the
// OBD_BLE_BT_TESTS it was given, when that is not empty) and exits $OBD_BLE_EXIT (default 0). A stub
// `swiftc` stands for macOS's /usr/bin/swiftc, an xcrun shim that is there with or without the
// Xcode Command Line Tools; a stub `xcrun` answers `--find swiftc`, and fails as xcrun does without
// them when $XCRUN_FAIL is set. While the file $HOLD names is there, `npm run build` (before it writes)
// and the kline build wait: a test that needs a run in progress puts it there and takes it away.

const scriptsDir = new URL("../../scripts/", import.meta.url).pathname;
const referenceDir = new URL("../../reference/", import.meta.url).pathname;
const STUB_ZIG = `#!/bin/sh
echo "$(basename "$PWD"): $*" >> "$ZIG_LOG"
if [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi
if [ "$(basename "$PWD")" = kline ]; then while [ -n "$HOLD" ] && [ -e "$HOLD" ]; do sleep 0.1; done; fi
if [ "$(basename "$PWD")" = ediabasd ]; then
  if [ -z "$ZIG_NO_BINARY" ]; then mkdir -p zig-out/bin && printf 'stub engine' > zig-out/bin/ediabasd; fi
  if [ -n "$ZIG_EXIT_EDIABASD" ]; then exit "$ZIG_EXIT_EDIABASD"; fi
fi
exit "\${ZIG_EXIT:-0}"
`;
const STUB_NPM = `#!/bin/sh
echo "$(basename "$PWD"): npm $*" >> "$NPM_LOG"
if [ "$1" = ci ]; then
  [ -f package.json ] && [ -f package-lock.json ] || { echo "npm ci: no package.json with its lockfile in $PWD" >&2; exit 1; }
  rm -rf node_modules
  if [ "$NPM_FAIL" = ci ]; then echo "npm error network" >&2; exit 1; fi
  if [ -z "$NPM_NO_MODULES" ]; then mkdir node_modules && echo new > node_modules/which; fi
  exit 0
fi
what="$1"
if [ "$1" = run ]; then what="$2"; fi
[ "$(cat node_modules/which)" = new ] || { echo "npm $what: not on the new packages" >&2; exit 1; }
if [ "$what" = build ]; then
  while [ -n "$HOLD" ] && [ -e "$HOLD" ]; do sleep 0.1; done
  mkdir -p dist && echo new > dist/which
  if [ -n "$NPM_SIGNAL" ]; then kill -"$NPM_SIGNAL" "$PPID"; kill -"$NPM_SIGNAL" $$; fi
  if [ -n "$NPM_SIGNAL_SCRIPT" ]; then kill -"$NPM_SIGNAL_SCRIPT" "$PPID"; sleep 1; mkdir -p dist && echo new > dist/which; fi
fi
if [ "$NPM_FAIL" = "$what" ]; then exit 1; fi
exit 0
`;
const STUB_UNAME = '#!/bin/sh\necho "${UNAME_S:-Linux}"\n';
const STUB_OBD_BLE_TEST = `#!/bin/sh
if [ -n "$OBD_BLE_BT_TESTS" ]; then echo "obd-ble: test.sh with OBD_BLE_BT_TESTS=$OBD_BLE_BT_TESTS" >> "$ZIG_LOG"; else echo "obd-ble: test.sh" >> "$ZIG_LOG"; fi
exit "\${OBD_BLE_EXIT:-0}"
`;
const STUB_XCRUN = `#!/bin/sh
[ "$1 $2" = "--find swiftc" ] || exit 64
if [ -n "$XCRUN_FAIL" ]; then echo "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)" >&2; exit 1; fi
echo /stub/swiftc
`;

let tmp = "";
let bin = "";

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "update-mac-")));
  for (const d of ["scripts", "reference", "kline", "ediabasd", "server", "bin", "obd-ble"]) mkdirSync(join(tmp, d));
  for (const [dir, to, s] of [[scriptsDir, "scripts", "update-mac.sh"], [referenceDir, "reference", "reference-engine.sh"], [referenceDir, "reference", "reference-replay.sh"]] as const) {
    if (existsSync(join(dir, s))) copyFileSync(join(dir, s), join(tmp, to, s));
  }
  copyFileSync(join(scriptsDir, "zig-pin.json"), join(tmp, "scripts", "zig-pin.json"));
  writeFileSync(join(tmp, "server", "package.json"), '{\n  "name": "stub",\n  "version": "1.2.3"\n}\n');
  writeFileSync(join(tmp, "server", "package-lock.json"), "{}\n");
  bin = join(tmp, "bin");
  writeFileSync(join(bin, "zig"), STUB_ZIG);
  chmodSync(join(bin, "zig"), 0o755);
  writeFileSync(join(bin, "npm"), STUB_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(join(bin, "uname"), STUB_UNAME);
  chmodSync(join(bin, "uname"), 0o755);
  writeFileSync(join(bin, "swiftc"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "swiftc"), 0o755);
  writeFileSync(join(bin, "xcrun"), STUB_XCRUN);
  chmodSync(join(bin, "xcrun"), 0o755);
  writeFileSync(join(tmp, "obd-ble", "test.sh"), STUB_OBD_BLE_TEST);
  chmodSync(join(tmp, "obd-ble", "test.sh"), 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const zigLogPath = () => join(tmp, "zig.log");
const npmLogPath = () => join(tmp, "npm.log");
const npmLog = (): string[] => (existsSync(npmLogPath()) ? readFileSync(npmLogPath(), "utf8").split("\n").filter((l) => l !== "") : []);
const pinPath = () => join(tmp, "engine-pin.json");

// The engine-only calls never reach `version`'s log line in the expectations: only builds are compared.
const zigLog = (): string[] =>
  existsSync(zigLogPath())
    ? readFileSync(zigLogPath(), "utf8")
        .split("\n")
        .filter((l) => l !== "" && !l.endsWith(": version"))
    : [];

function spawn(script: string, args: string[], env: Record<string, string>, path: string) {
  const r = spawnSync("bash", [join(tmp, script.startsWith("reference-") ? "reference" : "scripts", script), ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { HOME: tmp, PATH: path, ZIG_LOG: zigLogPath(), NPM_LOG: npmLogPath(), ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const run = (args: string[], env: Record<string, string>, opts: { path?: string } = {}) =>
  spawn("update-mac.sh", args, env, opts.path ?? `${bin}:/usr/bin:/bin`);

/** A test that runs the update script through the stubs spawns several processes: well under 1 s
 *  alone, more than vitest's 5 s default on a loaded machine. */
const RUN_SCRIPT_MS = 30_000;

const runRef = (args: string[], env: Record<string, string>) => spawn("reference-engine.sh", args, env, "/usr/bin:/bin");

function stubEngine(body: string) {
  const dir = join(tmp, "reference", "engine", "ediabasd-net", "bin", "Release", "net10.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ediabasd"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "ediabasd"), 0o755);
}

/** The .NET replay build (reference/harness/ediabasd-replay), as a stub. */
function stubReplay(body: string) {
  const dir = join(tmp, "reference", "harness", "ediabasd-replay", "bin", "Release", "net10.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ediabasd-replay"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "ediabasd-replay"), 0o755);
}

// Each test runs the whole script once or more, with its many short processes: on a busy Mac over the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

describe("scripts/update-mac.sh --engine-only", () => {
  it("builds kline, then ediabasd, ReleaseSafe, and says what it built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(r.status).toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).toContain(`Built: ${tmp}/ediabasd/zig-out/bin/ediabasd`);
    expect(r.stdout).toContain(`Pinned: ${tmp}/ediabasd/zig-out/bin/ediabasd (sha256 `);
    expect(r.stdout).not.toContain("server/dist/index.js");
  });
  it("pins the engine it built: its real path and SHA-256 in engine-pin.json, mode 0600, and says so", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(r.status).toBe(0);
    const engine = realpathSync(join(tmp, "ediabasd", "zig-out", "bin", "ediabasd"));
    const sha = createHash("sha256").update(readFileSync(engine)).digest("hex");
    expect(r.stdout).toContain(`Pinned: ${engine} (sha256 ${sha.slice(0, 12)})`);
    const pin = JSON.parse(readFileSync(pinPath(), "utf8")) as { version: number; engines: Record<string, string>[] };
    expect(pin.version).toBe(1);
    expect(pin.engines).toHaveLength(1);
    // No git in the temp tree: the commit is "unknown", and the dirty check does not stop the script.
    expect(pin.engines[0]).toEqual({ path: engine, sha256: sha, commit: "unknown", pinnedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) as unknown as string });
    expect(statSync(pinPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(tmp).filter((f) => f.startsWith("engine-pin"))).toEqual(["engine-pin.json"]);
  });
  it("a failing ediabasd build pins nothing, even with a binary left behind", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0", ZIG_EXIT_EDIABASD: "1" });
    expect(r.status).not.toBe(0);
    expect(existsSync(pinPath())).toBe(false);
    expect(r.stdout).not.toContain("Pinned:");
  });
  it("a build that leaves no binary stops with a clear message and pins nothing", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0", ZIG_NO_BINARY: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`update-mac.sh: the ediabasd build left no ${tmp}/ediabasd/zig-out/bin/ediabasd; nothing was pinned.`);
    expect(existsSync(pinPath())).toBe(false);
  });
  it("without shasum it hashes with sha256sum, and without either it stops before pinning", () => {
    // A PATH of only the tools the script uses, with shasum left out.
    const tools = join(tmp, "tools");
    mkdirSync(tools);
    const which = (c: string) => spawnSync("sh", ["-c", `command -v ${c}`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } }).stdout.trim();
    for (const c of ["bash", "dirname", "basename", "cut", "date", "mv", "mkdir", "sed", "ln", "readlink", "rm"]) symlinkSync(which(c), join(tools, c));
    symlinkSync(join(bin, "zig"), join(tools, "zig"));
    symlinkSync(join(bin, "uname"), join(tools, "uname"));
    const sha256sum = which("sha256sum");
    if (sha256sum !== "") {
      symlinkSync(sha256sum, join(tools, "sha256sum"));
      const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" }, { path: tools });
      expect(r.status).toBe(0);
      const engine = join(tmp, "ediabasd", "zig-out", "bin", "ediabasd");
      const pin = JSON.parse(readFileSync(pinPath(), "utf8")) as { engines: { sha256: string }[] };
      expect(pin.engines[0]!.sha256).toBe(createHash("sha256").update(readFileSync(engine)).digest("hex"));
      rmSync(pinPath());
      rmSync(join(tools, "sha256sum"));
    }
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" }, { path: tools });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("update-mac.sh: neither shasum nor sha256sum was found, so the engine cannot be pinned.");
    expect(existsSync(pinPath())).toBe(false);
  }, RUN_SCRIPT_MS);
  it("--no-engine leaves an existing pin as it is", () => {
    writeFileSync(pinPath(), "an earlier pin");
    const r = run(["--no-pull", "--no-engine"], {});
    expect(r.status).toBe(0);
    expect(zigLog()).toEqual([]);
    expect(readFileSync(pinPath(), "utf8")).toBe("an earlier pin");
    expect(r.stdout).not.toContain("Pinned:");
  });
  it("another zig stops it before anything is built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.15.2" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("update-mac.sh: zig is 0.15.2; the engine needs 0.16.0.");
    expect(zigLog()).toEqual([]);
  });
  it("takes the version it needs from scripts/zig-pin.json, and stops when that has none or is not there", () => {
    const pin = join(tmp, "scripts", "zig-pin.json");
    writeFileSync(pin, readFileSync(pin, "utf8").replace('"version": "0.16.0"', '"version": "0.99.0"'));
    const other = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("update-mac.sh: zig is 0.16.0; the engine needs 0.99.0.");
    writeFileSync(pin, "{}\n");
    const none = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    rmSync(pin);
    const missing = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    for (const r of [none, missing]) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`update-mac.sh: could not read the Zig version from ${pin}`);
    }
    expect(zigLog()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("no zig on PATH says how to get it, and names --no-engine", () => {
    const r = run(["--no-pull", "--engine-only"], {}, { path: "/usr/bin:/bin" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("zig not found. The engine needs Zig 0.16.0 exactly on PATH (https://ziglang.org/download/ keeps it), or pass --no-engine to rebuild only the Mac server.");
  });
  it("a failing kline build stops before ediabasd, and before the Mac server", () => {
    const r = run(["--no-pull"], { ZIG_VERSION: "0.16.0", ZIG_EXIT: "1" });
    expect(r.status).not.toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).not.toContain("server/dist/index.js");
  });
  it("on macOS builds and checks the obd-ble helper (obd-ble/test.sh) after ediabasd, without its Bluetooth checks whatever the caller exported", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0", UNAME_S: "Darwin", OBD_BLE_BT_TESTS: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe", "obd-ble: test.sh"]);
    expect(r.stdout).toContain(`Built: ${tmp}/obd-ble/out/obd-ble`);
  }, RUN_SCRIPT_MS);
  it("on Linux leaves the obd-ble helper alone", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0", UNAME_S: "Linux" });
    expect(r.status, r.stderr).toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout + r.stderr).not.toContain("obd-ble");
  }, RUN_SCRIPT_MS);
  it("on macOS a failing obd-ble/test.sh stops it before the Mac server", () => {
    const r = run(["--no-pull"], { ZIG_VERSION: "0.16.0", UNAME_S: "Darwin", OBD_BLE_EXIT: "1" });
    expect(r.status).not.toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe", "obd-ble: test.sh"]);
    expect(r.stdout).not.toContain("server/dist/index.js");
  }, RUN_SCRIPT_MS);
  it("on macOS without the Command Line Tools (swiftc's shim on PATH, xcrun finding no swiftc) says to install them, then gives xcrun's own words, and stops before anything is built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0", UNAME_S: "Darwin", XCRUN_FAIL: "1" });
    expect(r.status).toBe(1);
    const message = "update-mac.sh: swiftc not found. The OBD reader's Bluetooth helper (obd-ble/) needs it on macOS: install the Xcode Command Line Tools (xcode-select --install), or pass --no-engine to rebuild only the Mac server.";
    // xcrun also fails with Xcode installed but its licence not accepted: its own stderr says which.
    expect(r.stderr).toContain(`${message}\nxcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)\n`);
    expect(zigLog()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("--no-engine with --engine-only, or an unknown argument, is usage", () => {
    expect(run(["--no-engine", "--engine-only"], {}).status).toBe(2);
    expect(run(["--fast"], {}).status).toBe(2);
  });
});

// Claude starts server/dist from this checkout, with server/node_modules: after a run that fails the two
// must still be the old ones, together.
describe("scripts/update-mac.sh and the live server's node_modules and dist", () => {
  const server = (...path: string[]) => join(tmp, "server", ...path);
  const put = (dir: string, which: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "which"), `${which}\n`);
  };
  /** What each of the two holds: "old", "new", "none" (not there) or "empty". */
  const live = () =>
    Object.fromEntries(
      ["node_modules", "dist"].map((d) => [d, !existsSync(server(d)) ? "none" : existsSync(server(d, "which")) ? readFileSync(server(d, "which"), "utf8").trim() : "empty"]),
    );
  const both = (which: string) => ({ node_modules: which, dist: which });
  const leftovers = () => readdirSync(server()).filter((f) => !["node_modules", "dist", "package.json", "package-lock.json"].includes(f));
  const putOld = () => {
    put(server("node_modules"), "old");
    put(server("dist"), "old");
  };

  it("installs in a folder of its own, then typechecks, tests and builds with the new packages, and leaves nothing behind", () => {
    putOld();
    writeFileSync(server("dist", "removed-source.js"), "stale\n");
    const r = run(["--no-pull", "--no-engine"], {});
    expect(r.status, r.stderr).toBe(0);
    expect(npmLog()).toEqual([".npm-update: npm ci", "server: npm run typecheck", "server: npm test", "server: npm run build"]);
    expect(live()).toEqual(both("new"));
    expect(readdirSync(server("dist")), "a removed source's output is gone").toEqual(["which"]);
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("works on a fresh clone, with neither yet", () => {
    const r = run(["--no-pull", "--no-engine"], {});
    expect(r.status, r.stderr).toBe(0);
    expect(live()).toEqual(both("new"));
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("a failed build on a fresh clone leaves no half of a server that looks built", () => {
    const r = run(["--no-pull", "--no-engine"], { NPM_FAIL: "build" });
    expect(r.status).not.toBe(0);
    expect(live()).toEqual(both("empty"));
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it.each<[string, Record<string, string>]>([
    ["npm ci fails", { NPM_FAIL: "ci" }],
    ["npm ci leaves no node_modules", { NPM_NO_MODULES: "1" }],
    ["the typecheck fails", { NPM_FAIL: "typecheck" }],
    ["a test fails", { NPM_FAIL: "test" }],
    ["the build fails, having written into dist", { NPM_FAIL: "build" }],
    ["the build is stopped by SIGINT", { NPM_SIGNAL: "INT" }],
    ["the build is stopped by SIGTERM", { NPM_SIGNAL: "TERM" }],
    ["the build is stopped by SIGHUP", { NPM_SIGNAL: "HUP" }],
    // spawnSync returns when the build, which holds the output open, has ended too.
    ["SIGTERM reaches the script alone, and the build writes on", { NPM_SIGNAL_SCRIPT: "TERM" }],
    ["SIGHUP reaches the script alone, and the build writes on", { NPM_SIGNAL_SCRIPT: "HUP" }],
  ])("keeps the old packages and the old dist when %s", (_what, env) => {
    putOld();
    const r = run(["--no-pull", "--no-engine"], env);
    expect(r.status).not.toBe(0);
    expect(live()).toEqual(both("old"));
    expect(leftovers()).toEqual([]);
    expect(r.stdout).not.toContain("Built:");
  }, RUN_SCRIPT_MS);

  // What SIGKILL leaves, where no trap runs, and the next run, which fails too.
  it.each<[string, string[], Record<string, string>]>([
    ["one whose npm ci fails", ["--no-pull", "--no-engine"], { NPM_FAIL: "ci" }],
    ["one with --engine-only", ["--no-pull", "--engine-only"], {}],
    ["one whose engine build fails", ["--no-pull"], { ZIG_EXIT: "1" }],
  ])("after a SIGKILL in the build, the next run puts both back: %s", (_what, args, env) => {
    putOld();
    run(["--no-pull", "--no-engine"], { NPM_SIGNAL: "KILL" });
    expect(live()).toEqual(both("new"));
    run(args, { ZIG_VERSION: "0.16.0", ...env });
    expect(live()).toEqual(both("old"));
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it.each<[string, () => void]>([
    ["before the new packages were in", () => {
      put(server("dist"), "old");
      put(server(".npm-update", "previous", "node_modules"), "old");
      put(server(".npm-update", "node_modules"), "new");
    }],
    ["before the build wrote anything", () => {
      put(server("node_modules"), "new");
      for (const d of ["node_modules", "dist"]) put(server(".npm-update", "previous", d), "old");
    }],
    ["half way through putting them back", () => {
      put(server("node_modules"), "old");
      put(server("dist"), "new");
      put(server(".npm-update", "previous", "dist"), "old");
    }],
  ])("after a kill %s, the next run puts back what is missing", (_what, left) => {
    left();
    run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(live()).toEqual(both("old"));
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("after a kill while a finished run deleted the old ones, puts nothing back", () => {
    for (const d of ["node_modules", "dist"]) {
      put(server(d), "in use");
      put(server(".npm-update", "replaced", d), "old");
    }
    run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(live()).toEqual(both("in use"));
    expect(leftovers()).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("installs in a git-ignored folder: an interrupted run does not make the tree dirty", () => {
    const root = new URL("../../", import.meta.url).pathname;
    const r = spawnSync("git", ["check-ignore", "server/.npm-update/package.json"], { cwd: root, encoding: "utf8" });
    expect(r.stdout.trim()).toBe("server/.npm-update/package.json");
  });
});

// Two runs share server/.npm-update/, server/node_modules, server/dist and engine-pin.json, so one runs
// at a time: the second stops at once. The lock is a symlink whose target is the run's pid.
describe("scripts/update-mac.sh, one at a time", () => {
  const lock = () => join(tmp, ".update-mac.lock");
  /** Every file of the lock's that is there (a dangling link too, which existsSync does not see). */
  const lockFiles = () => readdirSync(tmp).filter((f) => f.startsWith(".update-mac"));
  const hold = () => join(tmp, "hold");
  const put = (which: string) => {
    for (const d of ["node_modules", "dist"]) {
      mkdirSync(join(tmp, "server", d), { recursive: true });
      writeFileSync(join(tmp, "server", d, "which"), `${which}\n`);
    }
  };
  const live = () => ["node_modules", "dist"].map((d) => readFileSync(join(tmp, "server", d, "which"), "utf8").trim());
  /** A run in the background; `env` reaches the stubs as in run(). */
  function start(args: string[], env: Record<string, string> = {}) {
    const child = spawnAsync("bash", [join(tmp, "scripts", "update-mac.sh"), ...args], {
      env: { HOME: tmp, PATH: `${bin}:/usr/bin:/bin`, ZIG_LOG: zigLogPath(), NPM_LOG: npmLogPath(), ZIG_VERSION: "0.16.0", HOLD: hold(), ...env },
    });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const done = new Promise<{ status: number | null; stderr: string }>((resolve) => child.on("close", (status) => resolve({ status, stderr })));
    return { child, pid: String(child.pid), done };
  }
  const until = (what: string, ok: () => boolean) => vi.waitFor(() => expect(ok(), what).toBe(true), { timeout: 15_000, interval: 50 });
  const building = () => until("the first run is in its build", () => npmLog().includes("server: npm run build"));
  // A test that fails half way must not leave its background run waiting.
  afterEach(() => rmSync(hold(), { force: true }));

  it("a second run while the first builds stops at once, names the first one's pid and changes nothing", async () => {
    put("old");
    writeFileSync(hold(), "");
    const first = start(["--no-pull", "--no-engine"]);
    await building();
    const kept = () => [readdirSync(join(tmp, "server")).sort(), readdirSync(join(tmp, "server", ".npm-update", "previous")).sort(), npmLog(), zigLog()];
    const before = kept();
    for (const args of [["--no-pull"], ["--no-pull", "--no-engine"], ["--no-pull", "--engine-only"], []]) {
      const second = run(args, { ZIG_VERSION: "0.16.0" });
      expect(second.status, args.join(" ")).toBe(1);
      expect(second.stderr).toContain(`another update of this checkout is running (process ${first.pid})`);
      expect(second.stdout).toBe("");
      expect(kept(), args.join(" ")).toEqual(before);
      expect(readlinkSync(lock())).toBe(first.pid);
    }
    rmSync(hold());
    const r = await first.done;
    expect(r.status, r.stderr).toBe(0);
    expect(live()).toEqual(["new", "new"]);
    expect(lockFiles()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it.each<[string, string[], Record<string, string>]>([
    ["finished", ["--no-pull"], {}],
    ["failed in the engine build", ["--no-pull"], { ZIG_EXIT: "1" }],
    ["failed in the server's build", ["--no-pull", "--no-engine"], { NPM_FAIL: "build" }],
    ["was refused its Zig", ["--no-pull"], { ZIG_VERSION: "0.15.2" }],
    ["was stopped by SIGINT", ["--no-pull", "--no-engine"], { NPM_SIGNAL: "INT" }],
    ["was stopped by SIGTERM", ["--no-pull", "--no-engine"], { NPM_SIGNAL: "TERM" }],
    ["was stopped by SIGHUP", ["--no-pull", "--no-engine"], { NPM_SIGNAL: "HUP" }],
  ])("leaves no lock when it %s", (_what, args, env) => {
    run(args, { ZIG_VERSION: "0.16.0", ...env });
    expect(lockFiles()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it("a SIGTERM to the script alone keeps the lock until the build it runs has ended", async () => {
    writeFileSync(hold(), "");
    const first = start(["--no-pull", "--engine-only"]);
    await until("the first run is in its engine build", () => zigLog().length > 0);
    first.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" }).stderr).toContain(`(process ${first.pid})`);
    rmSync(hold());
    expect((await first.done).status).toBe(143);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe"]);
    expect(lockFiles()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it("takes over the lock of a run that was killed, and gives it back at the end", () => {
    put("old");
    run(["--no-pull", "--no-engine"], { NPM_SIGNAL: "KILL" });
    expect(lockFiles()).toEqual([".update-mac.lock"]);
    const r = run(["--no-pull", "--no-engine"], {});
    expect(r.status, r.stderr).toBe(0);
    expect(live()).toEqual(["new", "new"]);
    expect(lockFiles()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it("a signal in the middle of a takeover leaves nothing that would stop the next run", () => {
    symlinkSync(String(spawnSync("true").pid), lock());
    writeFileSync(join(bin, "mkdir"), '#!/bin/sh\n/bin/mkdir "$@" || exit\ncase "$1" in *.takeover) kill -TERM "$PPID" ;; esac\n');
    chmodSync(join(bin, "mkdir"), 0o755);
    const r = run(["--no-pull", "--no-engine"], {});
    expect(lockFiles()).toEqual([]);
    expect(r.status, r.stderr).toBe(0);
  }, RUN_SCRIPT_MS);

  it("of several runs that find a killed run's lock at once, one goes on", async () => {
    run(["--no-pull", "--no-engine"], { NPM_SIGNAL: "KILL" });
    rmSync(npmLogPath());
    writeFileSync(hold(), "");
    const runs = [1, 2, 3, 4, 5].map(() => start(["--no-pull", "--no-engine"]));
    let ended = 0;
    for (const r of runs) void r.done.then(() => ended++);
    await until("all but one have stopped", () => ended === 4);
    await building();
    rmSync(hold());
    const results = await Promise.all(runs.map((r) => r.done));
    expect(results.map((r) => r.status).sort()).toEqual([0, 1, 1, 1, 1]);
    for (const r of results.filter((r) => r.status !== 0)) expect(r.stderr).toMatch(/^update-mac\.sh: (another update of this checkout is running|could not take the lock)/);
    expect(npmLog().filter((l) => l.endsWith("npm ci"))).toHaveLength(1);
    expect(lockFiles()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it("when the pid now belongs to another program, says what to delete, and runs once that is done", () => {
    symlinkSync(String(process.pid), lock());
    const r = run(["--no-pull", "--no-engine"], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`(process ${process.pid})`);
    expect(r.stderr).toContain(`delete ${lock()} and run this again`);
    expect(npmLog()).toEqual([]);
    rmSync(lock());
    expect(run(["--no-pull", "--no-engine"], {}).status).toBe(0);
  }, RUN_SCRIPT_MS);

  it("a lock it cannot read, or a takeover cut short, stops it too, naming what to delete", () => {
    writeFileSync(lock(), "");
    const unreadable = run(["--no-pull", "--no-engine"], {});
    rmSync(lock());
    const gone = String(spawnSync("true").pid);
    symlinkSync(gone, lock());
    mkdirSync(`${lock()}.takeover`);
    const cutShort = run(["--no-pull", "--no-engine"], {});
    for (const r of [unreadable, cutShort]) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`delete ${lock()} and ${lock()}.takeover and run this again`);
    }
    expect(readlinkSync(lock())).toBe(gone);
    expect(npmLog()).toEqual([]);
  }, RUN_SCRIPT_MS);

  it("is git-ignored, with what a takeover leaves", () => {
    const files = [".update-mac.lock", ".update-mac.lock.takeover"];
    const r = spawnSync("git", ["check-ignore", ...files], { cwd: new URL("../../", import.meta.url).pathname, encoding: "utf8" });
    expect(r.stdout.trim().split("\n")).toEqual(files);
  });
});

// bash goes on with the script it opened, so after a pull that brought a new update-mac.sh the rest
// of the run must be the new one's.
describe("scripts/update-mac.sh after a pull", () => {
  let upstream: TempRepo;
  let clone = "";
  /** A commit upstream: this update-mac.sh with a line of its own at the end. */
  const publish = (mark: string) => {
    upstream.put("scripts/update-mac.sh", `${readFileSync(join(scriptsDir, "update-mac.sh"), "utf8")}\necho "${mark}: $*"\n`);
    upstream.git("add", "scripts/update-mac.sh");
    upstream.git("commit", "-q", "-m", mark);
  };
  beforeEach(() => {
    upstream = makeTempRepo("update-mac-upstream-");
    for (const d of ["kline", "ediabasd"]) upstream.put(`${d}/README.md`, "stub\n");
    upstream.put("scripts/zig-pin.json", readFileSync(join(scriptsDir, "zig-pin.json")));
    upstream.put("server/package.json", '{\n  "version": "1.2.3"\n}\n');
    upstream.put("server/package-lock.json", "{}\n");
    upstream.put(".gitignore", "node_modules/\ndist/\nzig-out/\nengine-pin.json\n.npm-update/\n");
    upstream.git("add", "kline", "ediabasd", "server", "scripts", ".gitignore");
    publish("first copy");
    clone = join(tmp, "clone");
    upstream.git("clone", "-q", upstream.dir, clone);
  });
  afterEach(() => {
    rmSync(upstream.dir, { recursive: true, force: true });
  });
  const update = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync("bash", [join(clone, "scripts", "update-mac.sh"), ...args], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...upstream.env, HOME: tmp, PATH: `${bin}:/usr/bin:/bin`, ZIG_LOG: zigLogPath(), NPM_LOG: npmLogPath(), ZIG_VERSION: "0.16.0", ...env },
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  it.each<[string[], string]>([
    [[], "second copy: --no-pull"],
    [["--no-engine"], "second copy: --no-pull --no-engine"],
    [["--engine-only"], "second copy: --no-pull --engine-only"],
  ])("that moved the checkout, runs the new copy once, with --no-pull and the same other flags (%j)", (args, last) => {
    publish("second copy");
    const r = update(args);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trimEnd().split("\n").slice(-1)).toEqual([last]);
    expect(r.stdout).not.toContain("first copy");
    // Each step ran once, not in both copies.
    expect(zigLog()).toEqual(args.includes("--no-engine") ? [] : ["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe"]);
    expect(npmLog().filter((l) => l.endsWith("npm ci"))).toHaveLength(args.includes("--engine-only") ? 0 : 1);
  }, RUN_SCRIPT_MS);
  it("keeps its lock in the new copy, which takes it again and gives it back", async () => {
    publish("second copy");
    const hold = join(tmp, "hold");
    writeFileSync(hold, "");
    const env = { ...upstream.env, HOME: tmp, PATH: `${bin}:/usr/bin:/bin`, ZIG_LOG: zigLogPath(), NPM_LOG: npmLogPath(), ZIG_VERSION: "0.16.0" };
    const first = spawnAsync("bash", [join(clone, "scripts", "update-mac.sh"), "--no-engine"], { env: { ...env, HOLD: hold } });
    let out = "";
    first.stdout.on("data", (d: Buffer) => (out += d.toString()));
    first.stderr.resume();
    const done = new Promise((resolve) => first.on("close", resolve));
    try {
      await vi.waitFor(() => expect(npmLog()).toContain("server: npm run build"), { timeout: 15_000, interval: 50 });
      expect(out).toContain("The pull moved this checkout");
      expect(readlinkSync(join(clone, ".update-mac.lock"))).toBe(String(first.pid));
      const second = update(["--no-engine"]);
      expect(second.status).toBe(1);
      expect(second.stderr).toContain(`(process ${first.pid})`);
    } finally {
      rmSync(hold);
    }
    expect(await done).toBe(0);
    expect(out).toContain("second copy: --no-pull --no-engine");
    expect(readdirSync(clone).filter((f) => f.startsWith(".update-mac"))).toEqual([]);
  }, RUN_SCRIPT_MS);
  it("that brought nothing, goes on in the same copy", () => {
    const r = update(["--no-engine"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trimEnd().split("\n").slice(-1)).toEqual(["first copy: --no-engine"]);
    expect(r.stdout).not.toContain("The pull moved this checkout");
  }, RUN_SCRIPT_MS);
  it("passes on the new copy's exit status", () => {
    publish("second copy");
    expect(update([], { ZIG_EXIT: "3" }).status).toBe(3);
  }, RUN_SCRIPT_MS);
});

// The MCP server was in mac-mcp/ before the repo layout change; an older checkout keeps that folder
// (git-ignored: its old dist/ and node_modules/), and a Claude config may still start its build.
describe("scripts/update-mac.sh and a leftover mac-mcp/ folder", () => {
  it("when it is there, ends with a note: the server moved, the folder can go, a config names server/dist/index.js; deletes nothing, exit status unchanged", () => {
    mkdirSync(join(tmp, "mac-mcp", "dist"), { recursive: true });
    writeFileSync(join(tmp, "mac-mcp", "dist", "index.js"), "old build\n");
    for (const args of [["--no-pull", "--no-engine"], ["--no-pull", "--engine-only"], ["--no-pull"]]) {
      const r = run(args, { ZIG_VERSION: "0.16.0" });
      expect(r.status, args.join(" ")).toBe(0);
      const lines = r.stdout.trimEnd().split("\n");
      expect(lines.slice(-2), args.join(" ")).toEqual([
        `Note: the MCP server moved from mac-mcp/ to server/. The leftover folder ${tmp}/mac-mcp (an old build, git-ignored) can be deleted.`,
        `A Claude Desktop config (claude_desktop_config.json) or a claude mcp registration that names ${tmp}/mac-mcp/dist/index.js must name ${tmp}/server/dist/index.js instead.`,
      ]);
      expect(r.stderr, args.join(" ")).not.toContain("mac-mcp");
      expect(readFileSync(join(tmp, "mac-mcp", "dist", "index.js"), "utf8")).toBe("old build\n");
    }
  });
  it("when it is not there, says nothing of it", () => {
    for (const args of [["--no-pull", "--no-engine"], ["--no-pull", "--engine-only"], ["--no-pull"]]) {
      const r = run(args, { ZIG_VERSION: "0.16.0" });
      expect(r.status, args.join(" ")).toBe(0);
      expect(r.stdout, args.join(" ")).not.toContain("mac-mcp");
      expect(r.stdout, args.join(" ")).not.toContain("Note:");
    }
  });
  it("a failing build stops before the note, with the build's exit status", () => {
    mkdirSync(join(tmp, "mac-mcp"));
    const r = run(["--no-pull"], { ZIG_VERSION: "0.16.0", ZIG_EXIT: "3" });
    expect(r.status).toBe(3);
    expect(r.stdout).not.toContain("Note:");
  });
});

describe("reference/reference-engine.sh", () => {
  it("execs the Release build with its arguments and a DOTNET_ROOT", () => {
    stubEngine('echo "$DOTNET_ROOT|$*"');
    expect(runRef(["serve", "--config", "/a b/c.json"], {}).stdout.trim()).toBe("/opt/homebrew/opt/dotnet@10/libexec|serve --config /a b/c.json");
    expect(runRef(["health"], { DOTNET_ROOT: "/x/dotnet" }).stdout.trim()).toBe("/x/dotnet|health");
  });
  it("not built: one line saying how to build it, exit 78", () => {
    const r = runRef(["serve"], {});
    expect(r.status).toBe(78);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toMatch(/reference-engine\.sh: .*net10\.0\/ediabasd is not built\. Build it: DOTNET_ROOT=\S+ \/opt\/homebrew\/opt\/dotnet@10\/bin\/dotnet build -c Release .*reference\/engine\/ediabasd-net/);
  });
  // m3-results section 69: the .NET replay build under the MCP server needs DOTNET_ROOT, which the
  // server does not pass on.
  it("--replay execs the .NET replay build with the rest of its arguments and a DOTNET_ROOT, never the Release engine", () => {
    stubEngine('echo "release|$*"');
    stubReplay('echo "$DOTNET_ROOT|replay|$*"');
    expect(runRef(["--replay", "serve", "--config", "/a b/c.json"], {}).stdout.trim()).toBe("/opt/homebrew/opt/dotnet@10/libexec|replay|serve --config /a b/c.json");
    expect(runRef(["--replay", "health"], { DOTNET_ROOT: "/x/dotnet" }).stdout.trim()).toBe("/x/dotnet|replay|health");
  });
  it("--replay, not built: one line saying how to build it, exit 78", () => {
    stubEngine('echo "release|$*"');
    const r = runRef(["--replay", "serve"], {});
    expect(r.status).toBe(78);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toMatch(/reference-engine\.sh: .*net10\.0\/ediabasd-replay is not built\. Build it: DOTNET_ROOT=\S+ \/opt\/homebrew\/opt\/dotnet@10\/bin\/dotnet build -c Release .*reference\/harness\/ediabasd-replay/);
  });
  it("reference-replay.sh, a value for EDIABASD_PATH (which takes no flag), is --replay", () => {
    stubReplay('echo "$DOTNET_ROOT|replay|$*"');
    expect(spawn("reference-replay.sh", ["serve", "--config", "c.json"], {}, "/usr/bin:/bin").stdout.trim()).toBe("/opt/homebrew/opt/dotnet@10/libexec|replay|serve --config c.json");
  });
});
