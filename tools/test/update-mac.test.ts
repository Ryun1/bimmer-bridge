import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The scripts run from a copy in a temp tree ({tmp}/scripts/..., {tmp}/reference/...), so their `repo`
// is the temp tree and nothing in the real checkout is built. A stub `zig` first on PATH logs "{dir}: {args}" to $ZIG_LOG,
// prints $ZIG_VERSION for `version`, and for `build`: in ediabasd/ writes zig-out/bin/ediabasd
// (unless $ZIG_NO_BINARY), then exits $ZIG_EXIT (default 0), or $ZIG_EXIT_EDIABASD there. A stub
// `npm` does nothing, so a run with the Mac server builds nothing either. A stub `uname` prints
// $UNAME_S (Linux when unset), so the macOS-only step, the obd-ble helper, runs only where a test
// asks for Darwin: there a stub obd-ble/test.sh logs "obd-ble: test.sh" to $ZIG_LOG (with the
// OBD_BLE_BT_TESTS it was given, when that is not empty) and exits $OBD_BLE_EXIT (default 0). A stub
// `swiftc` stands for macOS's /usr/bin/swiftc, an xcrun shim that is there with or without the
// Xcode Command Line Tools; a stub `xcrun` answers `--find swiftc`, and fails as xcrun does without
// them when $XCRUN_FAIL is set.

const scriptsDir = new URL("../../scripts/", import.meta.url).pathname;
const referenceDir = new URL("../../reference/", import.meta.url).pathname;
const STUB_ZIG = `#!/bin/sh
echo "$(basename "$PWD"): $*" >> "$ZIG_LOG"
if [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi
if [ "$(basename "$PWD")" = ediabasd ]; then
  if [ -z "$ZIG_NO_BINARY" ]; then mkdir -p zig-out/bin && printf 'stub engine' > zig-out/bin/ediabasd; fi
  if [ -n "$ZIG_EXIT_EDIABASD" ]; then exit "$ZIG_EXIT_EDIABASD"; fi
fi
exit "\${ZIG_EXIT:-0}"
`;
const STUB_NPM = "#!/bin/sh\nexit 0\n";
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
    env: { HOME: tmp, PATH: path, ZIG_LOG: zigLogPath(), ...env },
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
    for (const c of ["bash", "dirname", "basename", "cut", "date", "mv", "mkdir"]) symlinkSync(which(c), join(tools, c));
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
    expect(r.stdout).not.toContain("mac-mcp/dist/index.js");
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
