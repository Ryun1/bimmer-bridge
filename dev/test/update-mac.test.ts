import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Both scripts run from a copy in a temp tree ({tmp}/dev/...), so their `repo` is the temp tree and
// nothing in the real checkout is built. A stub `zig` first on PATH logs "{dir}: {args}" to $ZIG_LOG,
// prints $ZIG_VERSION for `version` and exits $ZIG_EXIT (default 0) for `build`.

const devDir = new URL("..", import.meta.url).pathname;
const STUB_ZIG = `#!/bin/sh
echo "$(basename "$PWD"): $*" >> "$ZIG_LOG"
if [ "$1" = version ]; then echo "$ZIG_VERSION"; exit 0; fi
exit "\${ZIG_EXIT:-0}"
`;

let tmp = "";
let bin = "";

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "update-mac-")));
  for (const d of ["dev", "kline", "ediabasd", "mac-mcp", "bin"]) mkdirSync(join(tmp, d));
  for (const s of ["update-mac.sh", "reference-engine.sh"]) {
    if (existsSync(join(devDir, s))) copyFileSync(join(devDir, s), join(tmp, "dev", s));
  }
  bin = join(tmp, "bin");
  writeFileSync(join(bin, "zig"), STUB_ZIG);
  chmodSync(join(bin, "zig"), 0o755);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const zigLogPath = () => join(tmp, "zig.log");

// The engine-only calls never reach `version`'s log line in the expectations: only builds are compared.
const zigLog = (): string[] =>
  existsSync(zigLogPath())
    ? readFileSync(zigLogPath(), "utf8")
        .split("\n")
        .filter((l) => l !== "" && !l.endsWith(": version"))
    : [];

function spawn(script: string, args: string[], env: Record<string, string>, path: string) {
  const r = spawnSync("bash", [join(tmp, "dev", script), ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { HOME: tmp, PATH: path, ZIG_LOG: zigLogPath(), ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const run = (args: string[], env: Record<string, string>, opts: { path?: string } = {}) =>
  spawn("update-mac.sh", args, env, opts.path ?? `${bin}:/usr/bin:/bin`);

const runRef = (args: string[], env: Record<string, string>) => spawn("reference-engine.sh", args, env, "/usr/bin:/bin");

function stubEngine(body: string) {
  const dir = join(tmp, "engine", "ediabasd-net", "bin", "Release", "net10.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ediabasd"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "ediabasd"), 0o755);
}

describe("dev/update-mac.sh --engine-only", () => {
  it("builds kline, then ediabasd, ReleaseSafe, and says what it built", () => {
    const r = run(["--no-pull", "--engine-only"], { ZIG_VERSION: "0.16.0" });
    expect(r.status).toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe", "ediabasd: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).toContain(`Built: ${tmp}/ediabasd/zig-out/bin/ediabasd`);
    expect(r.stdout).not.toContain("mac-mcp/dist/index.js");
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
    expect(r.stderr).toContain("zig not found. The native engine needs Zig 0.16.0 (brew install zig), or pass --no-engine for a VM-only setup.");
  });
  it("a failing kline build stops before ediabasd, and before the Mac server", () => {
    const r = run(["--no-pull"], { ZIG_VERSION: "0.16.0", ZIG_EXIT: "1" });
    expect(r.status).not.toBe(0);
    expect(zigLog()).toEqual(["kline: build -Doptimize=ReleaseSafe"]);
    expect(r.stdout).not.toContain("mac-mcp/dist/index.js");
  });
  it("--no-engine with --engine-only, or an unknown argument, is usage", () => {
    expect(run(["--no-engine", "--engine-only"], {}).status).toBe(2);
    expect(run(["--fast"], {}).status).toBe(2);
  });
});

describe("dev/reference-engine.sh", () => {
  it("execs the Release build with its arguments and a DOTNET_ROOT", () => {
    stubEngine('echo "$DOTNET_ROOT|$*"');
    expect(runRef(["serve", "--config", "/a b/c.json"], {}).stdout.trim()).toBe("/opt/homebrew/opt/dotnet@10/libexec|serve --config /a b/c.json");
    expect(runRef(["health"], { DOTNET_ROOT: "/x/dotnet" }).stdout.trim()).toBe("/x/dotnet|health");
  });
  it("not built: one line saying how to build it, exit 78", () => {
    const r = runRef(["serve"], {});
    expect(r.status).toBe(78);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toMatch(/reference-engine\.sh: .*net10\.0\/ediabasd is not built\. Build it: DOTNET_ROOT=\S+ \/opt\/homebrew\/opt\/dotnet@10\/bin\/dotnet build -c Release .*engine\/ediabasd-net/);
  });
});
