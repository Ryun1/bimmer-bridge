// tools/test/stage-install.test.ts
// scripts/stage-install.sh lays an already built tree out under a prefix (docs/development.md,
// "Releasing"). It runs from a copy in a fake tree under the system temp folder ({tmp}/tree/scripts/),
// so its tree is the fake one: a two-line "ediabasd" and "kline", a dist/index.js, and a
// node_modules with one runtime package and three dev ones that `npm prune --omit=dev` must take
// out. Nothing in the real checkout is read or written. The launcher is run with a fake `node`
// first on PATH, which prints its environment and arguments as JSON. The tree also holds a fake
// obd-ble helper (obd-ble/out/obd-ble), which the script stages on macOS only; stageOn() puts a
// fake `uname` first on PATH, so both platforms' layouts are checked on either.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scriptsDir = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "scripts");

let tmp = "";
let tree = "";
let prefix = "";
let fakeBin = "";
let fakeUname = "";

function put(path: string, content: string, mode?: number) {
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  writeFileSync(join(tree, path), content);
  if (mode !== undefined) chmodSync(join(tree, path), mode);
}

/** The fake built tree: what release.sh's build leaves, plus what a prefix must never hold. */
function fakeTree() {
  mkdirSync(join(tree, "scripts"), { recursive: true });
  copyFileSync(join(scriptsDir, "stage-install.sh"), join(tree, "scripts", "stage-install.sh"));
  chmodSync(join(tree, "scripts", "stage-install.sh"), 0o755);
  put("VERSION", "9.8.7\n");
  put("ediabasd/zig-out/bin/ediabasd", "#!/bin/sh\necho fake ediabasd\n", 0o755);
  put("kline/zig-out/bin/kline", "#!/bin/sh\necho fake kline\n", 0o755);
  put("obd-ble/out/obd-ble", "#!/bin/sh\necho fake obd-ble\n", 0o755);
  for (const f of ["policy.json", "deny-reasons.json", "telegrams.json", "obd.json", "cases/policy-cases.json"]) put(`policy/${f}`, "{}\n");
  put("server/dist/index.js", "#!/usr/bin/env node\n");
  put("server/dist/obdlog.js", "#!/usr/bin/env node\n");
  put("server/dist/obdlogd.js", "#!/usr/bin/env node\n");
  const pkg = { name: "fake-mcp", version: "9.8.7", dependencies: { dep: "1.0.0" }, devDependencies: { vitest: "1.0.0", typescript: "1.0.0", "@types/node": "1.0.0" } };
  put("server/package.json", JSON.stringify(pkg));
  const lockPackages: Record<string, unknown> = { "": { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies } };
  lockPackages["node_modules/dep"] = { version: "1.0.0" };
  for (const d of ["vitest", "typescript", "@types/node"]) lockPackages[`node_modules/${d}`] = { version: "1.0.0", dev: true };
  put("server/package-lock.json", JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: lockPackages }));
  for (const d of ["dep", "vitest", "typescript", "@types/node"]) put(`server/node_modules/${d}/package.json`, JSON.stringify({ name: d, version: "1.0.0" }));
  // A runtime package's own test fixtures (as fast-uri and json-schema-traverse ship): kept.
  put("server/node_modules/dep/test/fixtures/case.json", "{}\n");
  put("server/src/index.ts", "// source, not shipped\n");
  put("server/src/obdlog.ts", "// source, not shipped\n");
  put("server/src/obdlogd.ts", "// source, not shipped\n");
  put("config.local.example.json", "{}\n");
  put("config.local.json", '{"_": "the owner\'s settings, never shipped"}\n');
  put("skills/dist/bimmer-bridge.skill", "zip");
  put("LICENSE", "licence\n");
  put("NOTICE.md", "notice\n");
  put("README.md", "readme\n");
  // What a prefix must never hold.
  put("ediabasd/.zig-cache/o/x", "cache");
  put("policy/cases/golden/x.jsonl", "{}\n");
  put("third_party/ediabaslib/a.prg", "x");
  put("engine-pin.json", "{}\n");
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "stage-install-")));
  tree = join(tmp, "tree");
  prefix = join(tmp, "prefix");
  fakeBin = join(tmp, "fake-bin");
  mkdirSync(fakeBin);
  // The fake node: its environment's three variables and its arguments, as JSON on stdout
  // (OBD_BLE_PATH as "(unset)" when it is unset).
  writeFileSync(
    join(fakeBin, "node"),
    `#!/bin/sh\nprintf '{"EDIABASD_PATH": "%s", "EDIABAS_LOCAL_CONFIG": "%s", "OBD_BLE_PATH": "%s", "argv0": "%s"}\\n' "$EDIABASD_PATH" "$EDIABAS_LOCAL_CONFIG" "\${OBD_BLE_PATH-(unset)}" "$1"\n`,
  );
  chmodSync(join(fakeBin, "node"), 0o755);
  // The fake uname: prints $FAKE_UNAME_S for -s (stageOn() puts it first on PATH).
  fakeUname = join(tmp, "fake-uname");
  mkdirSync(fakeUname);
  writeFileSync(join(fakeUname, "uname"), '#!/bin/sh\necho "$FAKE_UNAME_S"\n');
  chmodSync(join(fakeUname, "uname"), 0o755);
  fakeTree();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** The environment the script runs with: npm's cache and logs in the temp folder, the real PATH. */
function baseEnv(): Record<string, string> {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, npm_config_cache: join(tmp, "npm-cache"), npm_config_update_notifier: "false" };
}

function stage(dir: string, ...extra: string[]) {
  const r = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--prefix", dir, ...extra], { encoding: "utf8", timeout: 60_000, env: baseEnv() });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A test that stages and then runs both launchers spawns several processes: about 1 s alone,
 *  more than vitest's 5 s default on a loaded machine. */
const STAGE_AND_RUN_MS = 30_000;

/** stage() as on `os`: a fake uname, first on PATH, says it is Darwin or Linux. */
function stageOn(os: "Darwin" | "Linux", dir: string, ...extra: string[]) {
  const base = baseEnv();
  const env: Record<string, string> = { ...base, PATH: `${fakeUname}:${base.PATH ?? "/usr/bin:/bin"}`, FAKE_UNAME_S: os };
  const r = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--prefix", dir, ...extra], { encoding: "utf8", timeout: 60_000, env });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function check(dir: string) {
  const r = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--check-only", dir], { encoding: "utf8", timeout: 20_000, env: baseEnv() });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function stageOk(dir: string, ...extra: string[]) {
  const r = stage(dir, ...extra);
  expect(r.status, r.stderr).toBe(0);
  return r;
}

/** Every file and link under `dir`, relative to it. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(relative(prefix, p));
  }
  return out;
}

function runWithFakeNode(launcher: string, o: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync(launcher, [], {
    encoding: "utf8",
    timeout: 20_000,
    cwd: o.cwd ?? tmp,
    env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: "/test-home", ...o.env },
  });
  expect(r.status, r.stderr).toBe(0);
  const got = JSON.parse(r.stdout) as { EDIABASD_PATH: string; EDIABAS_LOCAL_CONFIG: string; OBD_BLE_PATH: string; argv0: string };
  return { ...got, argv: [got.argv0] };
}

describe("scripts/stage-install.sh", () => {
  it("lays out the prefix", () => {
    stageOk(prefix);
    for (const p of [
      "bin/ediabasd",
      "bin/kline",
      "bin/bimmer-bridge-mcp",
      "bin/bimmer-bridge-obdlog",
      "libexec/bimmer-bridge/VERSION",
      "libexec/bimmer-bridge/policy/policy.json",
      "libexec/bimmer-bridge/policy/deny-reasons.json",
      "libexec/bimmer-bridge/policy/telegrams.json",
      "libexec/bimmer-bridge/policy/obd.json",
      "libexec/bimmer-bridge/server/dist/index.js",
      "libexec/bimmer-bridge/server/dist/obdlog.js",
      "libexec/bimmer-bridge/server/dist/obdlogd.js",
      "libexec/bimmer-bridge/server/package.json",
      "libexec/bimmer-bridge/server/node_modules/dep/package.json",
      "share/bimmer-bridge/config.local.example.json",
      "share/bimmer-bridge/skills/bimmer-bridge.skill",
      "share/doc/bimmer-bridge/LICENSE",
      "share/doc/bimmer-bridge/NOTICE.md",
      "share/doc/bimmer-bridge/README.md",
    ])
      expect(existsSync(join(prefix, p)), p).toBe(true);
    for (const p of ["bin/ediabasd", "bin/kline", "bin/bimmer-bridge-mcp", "bin/bimmer-bridge-obdlog"]) expect(statSync(join(prefix, p)).mode & 0o111, p).toBe(0o111);
    expect(readFileSync(join(prefix, "libexec/bimmer-bridge/VERSION"), "utf8").trim()).toBe("9.8.7");
  });

  it("bimmer-bridge-obdlog runs the OBD logger's CLI with the same settings file as the server", () => {
    stageOk(prefix);
    const env = runWithFakeNode(join(prefix, "bin/bimmer-bridge-obdlog"));
    expect(env.argv0).toBe(join(prefix, "libexec/bimmer-bridge/server/dist/obdlog.js"));
    expect(env.EDIABAS_LOCAL_CONFIG).toBe("/test-home/.config/bimmer-bridge/bridge.json");
    expect(env.EDIABASD_PATH).toBe(join(prefix, "bin/ediabasd"));
  });

  it("on macOS stages the obd-ble helper as libexec/bimmer-bridge/obd-ble, mode 755, never in bin/, and both launchers set OBD_BLE_PATH to it", () => {
    const r = stageOn("Darwin", prefix);
    expect(r.status, r.stderr).toBe(0);
    const helper = join(prefix, "libexec/bimmer-bridge/obd-ble");
    expect(readFileSync(helper, "utf8")).toBe("#!/bin/sh\necho fake obd-ble\n");
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    // bin/ is what Homebrew links onto PATH: the relay stays behind the server's gate.
    expect(existsSync(join(prefix, "bin/obd-ble"))).toBe(false);
    expect(readdirSync(join(prefix, "bin")).sort()).toEqual(["bimmer-bridge-mcp", "bimmer-bridge-obdlog", "ediabasd", "kline"]);
    for (const l of ["bin/bimmer-bridge-mcp", "bin/bimmer-bridge-obdlog"]) {
      expect(readFileSync(join(prefix, l), "utf8"), l).toContain("OBD_BLE_PATH");
      expect(runWithFakeNode(join(prefix, l)).OBD_BLE_PATH, l).toBe(helper);
    }
    expect(check(prefix).status).toBe(0);
  }, STAGE_AND_RUN_MS);

  it("on macOS a tree without obd-ble/out/obd-ble is not built: it stops, naming it, and leaves no prefix", () => {
    rmSync(join(tree, "obd-ble"), { recursive: true });
    const r = stageOn("Darwin", prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`not built, or missing: ${tree}/obd-ble/out/obd-ble`);
    expect(r.stderr).toContain("obd-ble/build.sh");
    expect(existsSync(prefix)).toBe(false);
  });

  it("on Linux a built helper is not copied, and the launchers leave OBD_BLE_PATH unset", () => {
    const r = stageOn("Linux", prefix);
    expect(r.status, r.stderr).toBe(0);
    expect(walk(prefix).filter((f) => f.includes("obd-ble"))).toEqual([]);
    for (const l of ["bin/bimmer-bridge-mcp", "bin/bimmer-bridge-obdlog"]) expect(runWithFakeNode(join(prefix, l)).OBD_BLE_PATH, l).toBe("(unset)");
  }, STAGE_AND_RUN_MS);

  it("on Linux the helper is not required: a tree without it stages, saying nothing of it", () => {
    rmSync(join(tree, "obd-ble"), { recursive: true });
    const r = stageOn("Linux", prefix);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toContain("obd-ble");
    expect(walk(prefix).filter((f) => f.includes("obd-ble"))).toEqual([]);
  }, STAGE_AND_RUN_MS);

  it("on macOS a staged helper that is not executable is not handed on: the launchers leave OBD_BLE_PATH unset", () => {
    expect(stageOn("Darwin", prefix).status).toBe(0);
    chmodSync(join(prefix, "libexec/bimmer-bridge/obd-ble"), 0o644);
    for (const l of ["bin/bimmer-bridge-mcp", "bin/bimmer-bridge-obdlog"]) expect(runWithFakeNode(join(prefix, l)).OBD_BLE_PATH, l).toBe("(unset)");
  }, STAGE_AND_RUN_MS);

  it("an OBD_BLE_PATH the user set wins, in both launchers", () => {
    expect(stageOn("Darwin", prefix).status).toBe(0);
    for (const l of ["bin/bimmer-bridge-mcp", "bin/bimmer-bridge-obdlog"]) {
      expect(runWithFakeNode(join(prefix, l), { env: { OBD_BLE_PATH: "/x/obd-ble" } }).OBD_BLE_PATH, l).toBe("/x/obd-ble");
    }
  }, STAGE_AND_RUN_MS);

  it("with no .skill file built, stages no skills, says so on stderr with how to build them, and still exits 0", () => {
    rmSync(join(tree, "skills"), { recursive: true });
    const r = stageOk(prefix);
    expect(existsSync(join(prefix, "share/bimmer-bridge/skills"))).toBe(false);
    expect(r.stderr).toContain("stage-install.sh: no .skill file in skills/dist, so no skills were staged; build them first with skills/install.sh --no-link.");
    // With them built, nothing is said.
    put("skills/dist/bimmer-bridge.skill", "zip");
    const again = stageOk(join(tmp, "prefix2"));
    expect(again.stderr).not.toContain("no skills were staged");
  });

  it("ships nothing it must not", () => {
    stageOk(prefix);
    const all = walk(prefix);
    // The patterns themselves are defined once, in the script (--check-only): its tests are below.
    expect(check(prefix).status).toBe(0);
    expect(all).toContain("libexec/bimmer-bridge/server/node_modules/dep/test/fixtures/case.json");
    expect(all.filter((f) => /node_modules\/(vitest|typescript|@types)\//.test(f))).toEqual([]);
    expect(all.filter((f) => /policy-cases|policy\/cases\/|server\/src\/|node_modules\/\.vite\//.test(f))).toEqual([]);
  });

  it("stages none of the caches a test run leaves in node_modules (vitest's .vitest-cache, vite's .vite-temp)", () => {
    put("server/node_modules/.vitest-cache/x", "cache");
    put("server/node_modules/.vite-temp/x", "cache");
    stageOk(prefix);
    expect(walk(prefix).filter((f) => /\.vitest-cache|\.vite-temp/.test(f))).toEqual([]);
  });

  it("refuses a stale build: a .js in server/dist with no source under server/src, by name, and leaves no prefix", () => {
    put("server/dist/extra.js", "// the output of a removed source\n");
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("server/dist/extra.js");
    expect(r.stderr).not.toContain("server/dist/index.js");
    expect(existsSync(prefix)).toBe(false);
  });

  it("refuses a stale source map or any other file in server/dist that is not the build of a source, and keeps a source's own map", () => {
    put("server/dist/index.js.map", "{}\n");
    put("server/dist/gone.js.map", "{}\n");
    put("server/dist/notes.txt", "x\n");
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("server/dist/gone.js.map");
    expect(r.stderr).toContain("server/dist/notes.txt");
    expect(r.stderr).not.toContain("server/dist/index.js.map");
    expect(existsSync(prefix)).toBe(false);
    rmSync(join(tree, "server/dist/gone.js.map"));
    rmSync(join(tree, "server/dist/notes.txt"));
    stageOk(prefix);
    expect(existsSync(join(prefix, "libexec/bimmer-bridge/server/dist/index.js.map"))).toBe(true);
  });

  it("stops when server/dist cannot be listed whole, and leaves no prefix", () => {
    const locked = join(tree, "server/dist/locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const r = stage(prefix);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("could not list");
      expect(existsSync(prefix)).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("requires NOTICE.md, naming it", () => {
    rmSync(join(tree, "NOTICE.md"));
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE.md");
    expect(existsSync(prefix)).toBe(false);
  });

  it("--node writes that node into the launcher, which then needs no node on PATH", () => {
    stageOk(prefix, "--absolute", "--node", join(fakeBin, "node"));
    const r = spawnSync(join(prefix, "bin/bimmer-bridge-mcp"), [], { encoding: "utf8", cwd: tmp, env: { PATH: "/usr/bin:/bin", HOME: "/test-home" } });
    expect(r.status, r.stderr).toBe(0);
    const got = JSON.parse(r.stdout) as { EDIABASD_PATH: string; argv0: string };
    expect(got.EDIABASD_PATH).toBe(join(prefix, "bin/ediabasd"));
    expect(got.argv0).toBe(join(prefix, "libexec/bimmer-bridge/server/dist/index.js"));
  });

  it("--node also holds without --absolute", () => {
    stageOk(prefix, "--node", join(fakeBin, "node"));
    const r = spawnSync(join(prefix, "bin/bimmer-bridge-mcp"), [], { encoding: "utf8", cwd: tmp, env: { PATH: "/usr/bin:/bin", HOME: "/test-home" } });
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as { argv0: string }).argv0).toBe(join(realpathSync(prefix), "libexec/bimmer-bridge/server/dist/index.js"));
  });

  it("with --node, a node that is gone when the launcher runs is named, exit 127", () => {
    const node = join(tmp, "later", "node");
    mkdirSync(dirname(node));
    copyFileSync(join(fakeBin, "node"), node);
    chmodSync(node, 0o755);
    stageOk(prefix, "--node", node);
    rmSync(node);
    const r = spawnSync(join(prefix, "bin/bimmer-bridge-mcp"), [], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: "/test-home" } });
    expect(r.status).toBe(127);
    expect(r.stderr).toContain(node);
  });

  it.each([
    ["a relative path", "node"],
    ["a path that does not exist", "/does-not-exist/bin/node"],
    ["a folder", "/usr/bin"],
  ])("refuses --node with %s, and writes nothing", (_what, node) => {
    const r = stage(prefix, "--node", node);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--node");
    expect(existsSync(prefix)).toBe(false);
  });

  it("writes --node's path into the launcher on the node= line only, never into a comment", () => {
    stageOk(prefix, "--node", join(fakeBin, "node"));
    const lines = readFileSync(join(prefix, "bin/bimmer-bridge-mcp"), "utf8").split("\n");
    expect(lines.filter((l) => l.includes(join(fakeBin, "node")))).toEqual([`node='${join(fakeBin, "node")}'`]);
  });

  it.each([
    ["a single quote", "it's"],
    ["a newline", "a\nb"],
    ["a tab", "a\tb"],
    ["a control character", "a\u0001b"],
    ["a DEL", "a\u007fb"],
  ])("refuses --node whose path holds %s, though it is an executable file, and writes nothing", (_what, folder) => {
    const node = join(tmp, folder, "node");
    mkdirSync(dirname(node));
    copyFileSync(join(fakeBin, "node"), node);
    chmodSync(node, 0o755);
    const r = stage(prefix, "--node", node);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--node");
    expect(existsSync(prefix)).toBe(false);
  });

  it("--node with --check-only or --check-list is a usage error", () => {
    const dir = join(tmp, "listed");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "x");
    const script = join(tree, "scripts", "stage-install.sh");
    const only = spawnSync("bash", [script, "--check-only", dir, "--node", join(fakeBin, "node")], { encoding: "utf8", env: baseEnv() });
    expect(only.status).toBe(2);
    expect(only.stderr).toContain("usage:");
    const list = spawnSync("bash", [script, "--node", join(fakeBin, "node"), "--check-list"], { input: "a.txt\n", encoding: "utf8", env: baseEnv() });
    expect(list.status).toBe(2);
    expect(list.stderr).toContain("usage:");
  });

  it("a prefix folder that was there, empty, is kept and emptied again when the stage fails", () => {
    mkdirSync(prefix);
    put("server/node_modules/dep/data/x.jsonl", "{}\n");
    expect(stage(prefix).status).toBe(1);
    expect(readdirSync(prefix)).toEqual([]);
  });

  it("stops, and leaves no prefix, when the tree would ship a recording or an assembly, even inside node_modules/", () => {
    put("server/node_modules/dep/data/x.jsonl", "{}\n");
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("node_modules/dep/data/x.jsonl");
    expect(existsSync(prefix)).toBe(false);
  });

  it("builds nothing: a tree that is not built stops it, naming what is missing, and leaves no prefix", () => {
    rmSync(join(tree, "ediabasd/zig-out"), { recursive: true });
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ediabasd/zig-out/bin/ediabasd");
    expect(existsSync(prefix)).toBe(false);
  });

  it.each(["server/dist/index.js", "server/dist/obdlog.js", "server/dist/obdlogd.js"])("a tree without %s (the server, the OBD CLI, the OBD recorder) is not built: it stops, naming it", (entry) => {
    rmSync(join(tree, entry));
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(entry);
    expect(existsSync(prefix)).toBe(false);
  });

  it("refuses a prefix that already holds files, and a missing or unknown argument", () => {
    mkdirSync(prefix);
    writeFileSync(join(prefix, "keep"), "x");
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not empty");
    expect(readFileSync(join(prefix, "keep"), "utf8")).toBe("x");
    const usage = spawnSync("bash", [join(tree, "scripts", "stage-install.sh")], { encoding: "utf8", env: baseEnv() });
    expect(usage.status).toBe(2);
    const unknown = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--prefix", join(tmp, "p2"), "--frob"], { encoding: "utf8", env: baseEnv() });
    expect(unknown.status).toBe(2);
  });

  it("the launcher finds its prefix through a relative symlink, as Homebrew links bin/", () => {
    stageOk(prefix);
    const links = join(tmp, "links", "bin");
    mkdirSync(links, { recursive: true });
    symlinkSync(relative(links, join(prefix, "bin/bimmer-bridge-mcp")), join(links, "bimmer-bridge-mcp"));
    const env = runWithFakeNode(join(links, "bimmer-bridge-mcp"), { cwd: tmpdir() });
    expect(env.EDIABASD_PATH).toBe(join(realpathSync(prefix), "bin/ediabasd"));
    expect(env.argv[0]).toBe(join(realpathSync(prefix), "libexec/bimmer-bridge/server/dist/index.js"));
  });

  it("with no node on PATH the launcher says what to install, exit 127", () => {
    stageOk(prefix);
    // Only what the launcher itself needs besides node.
    const tools = join(tmp, "tools");
    mkdirSync(tools);
    for (const t of ["dirname", "readlink"]) {
      const at = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
      symlinkSync(at, join(tools, t));
    }
    const r = spawnSync(join(prefix, "bin/bimmer-bridge-mcp"), [], { encoding: "utf8", env: { PATH: tools, HOME: "/test-home" } });
    expect(r.status).toBe(127);
    expect(r.stderr.trim().split("\n")).toEqual([
      "bimmer-bridge-mcp: node was not found on PATH, so the bimmer-bridge MCP server did not start: install Node.js 20 or later (brew install node), or start it with node's folder on PATH.",
    ]);
  });

  it("the launcher finds its prefix through a symlink and from another directory", () => {
    stageOk(prefix);
    const other = join(tmp, "other");
    mkdirSync(other);
    symlinkSync(join(prefix, "bin/bimmer-bridge-mcp"), join(other, "mcp"));
    const env = runWithFakeNode(join(other, "mcp"), { cwd: tmpdir() });
    expect(env.EDIABASD_PATH).toBe(join(realpathSync(prefix), "bin/ediabasd"));
    expect(env.EDIABAS_LOCAL_CONFIG).toMatch(/\/bimmer-bridge\/bridge\.json$/);
    expect(env.EDIABAS_LOCAL_CONFIG).toBe("/test-home/.config/bimmer-bridge/bridge.json");
    expect(env.argv[0]).toBe(join(realpathSync(prefix), "libexec/bimmer-bridge/server/dist/index.js"));
  });

  it("the launcher's settings file is under an absolute XDG_CONFIG_HOME, and under HOME when it is relative", () => {
    stageOk(prefix);
    const launcher = join(prefix, "bin/bimmer-bridge-mcp");
    expect(runWithFakeNode(launcher, { env: { XDG_CONFIG_HOME: "/xdg" } }).EDIABAS_LOCAL_CONFIG).toBe("/xdg/bimmer-bridge/bridge.json");
    expect(runWithFakeNode(launcher, { env: { XDG_CONFIG_HOME: "rel" } }).EDIABAS_LOCAL_CONFIG).toBe("/test-home/.config/bimmer-bridge/bridge.json");
  });

  it("a value the user set wins", () => {
    stageOk(prefix);
    const launcher = join(prefix, "bin/bimmer-bridge-mcp");
    expect(runWithFakeNode(launcher, { env: { EDIABASD_PATH: "/x/ediabasd" } }).EDIABASD_PATH).toBe("/x/ediabasd");
    expect(runWithFakeNode(launcher, { env: { EDIABAS_LOCAL_CONFIG: "/x/bridge.json" } }).EDIABAS_LOCAL_CONFIG).toBe("/x/bridge.json");
  });

  it("--absolute writes the prefix in, so a copy of the launcher elsewhere still finds it", () => {
    stageOk(prefix, "--absolute");
    const copy = join(tmp, "elsewhere", "mcp");
    mkdirSync(dirname(copy));
    copyFileSync(join(prefix, "bin/bimmer-bridge-mcp"), copy);
    chmodSync(copy, 0o755);
    const env = runWithFakeNode(copy);
    expect(env.EDIABASD_PATH).toBe(join(prefix, "bin/ediabasd"));
    expect(env.argv[0]).toBe(join(prefix, "libexec/bimmer-bridge/server/dist/index.js"));
  });

  it("--absolute holds a prefix with a space in it", () => {
    const spaced = join(tmp, "Application Support", "bimmer bridge");
    stageOk(spaced, "--absolute");
    const env = runWithFakeNode(join(spaced, "bin/bimmer-bridge-mcp"));
    expect(env.EDIABASD_PATH).toBe(join(spaced, "bin/ediabasd"));
    expect(env.argv[0]).toBe(join(spaced, "libexec/bimmer-bridge/server/dist/index.js"));
  });
});

describe("scripts/stage-install.sh --engine-prefix: an engine built somewhere else than ediabasd/zig-out", () => {
  it("stages DIR/bin/ediabasd, and needs no ediabasd/zig-out", () => {
    const built = join(tmp, "built engine");
    mkdirSync(join(built, "bin"), { recursive: true });
    writeFileSync(join(built, "bin", "ediabasd"), "#!/bin/sh\necho another ediabasd\n");
    rmSync(join(tree, "ediabasd", "zig-out"), { recursive: true });
    const r = stage(prefix, "--engine-prefix", built);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(prefix, "bin", "ediabasd"), "utf8")).toBe("#!/bin/sh\necho another ediabasd\n");
    expect(statSync(join(prefix, "bin", "ediabasd")).mode & 0o777).toBe(0o755);
  }, STAGE_AND_RUN_MS);
  it("stops, naming the file, when that folder has no engine, though ediabasd/zig-out has one", () => {
    const r = stage(prefix, "--engine-prefix", join(tmp, "nothing"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`not built, or missing: ${tmp}/nothing/bin/ediabasd`);
    expect(existsSync(prefix)).toBe(false);
  });
  it("is a usage error with no folder, an empty one, or beside --check-only", () => {
    expect(stage(prefix, "--engine-prefix").status).toBe(2);
    expect(stage(prefix, "--engine-prefix", "").status).toBe(2);
    const r = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--check-only", tree, "--engine-prefix", tmp], { encoding: "utf8", env: baseEnv() });
    expect(r.status).toBe(2);
  });
});

describe("scripts/stage-install.sh --check-only: what a release must not hold, defined once", () => {
  function treeWith(...files: string[]) {
    const dir = join(tmp, "checked");
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }
    return dir;
  }
  it("passes a clean tree, and a runtime package's own fixtures inside node_modules/", () => {
    const r = check(treeWith("bin/ediabasd", "libexec/bimmer-bridge/server/node_modules/fast-uri/test/fixtures/a.json"));
    expect(r.status, r.stderr).toBe(0);
  });
  it.each([
    ["share/golden/job-cases.json"],
    ["share/FIXTURES/a.json"],
    ["third_party/ediabaslib/a.txt"],
    ["libexec/bimmer-bridge/server/node_modules/dep/third_party/a.js"],
    ["libexec/bimmer-bridge/server/node_modules/dep/golden/a.js"],
    ["share/vm-setup/x"],
    // The watch side's four folders, at the root or deeper.
    ...["server", "agent", "vm-scripts", "deploy"].flatMap((d) => [[`watch/${d}/x`], [`share/watch/${d}`]]),
    ["share/config.local.json"],
    ["engine-pin.json"],
    ["ecu/X.PRG"],
    ["bin/EdiabasAgent.EXE"],
    ["libexec/bimmer-bridge/server/node_modules/dep/rec.jsonl"],
    ["libexec/bimmer-bridge/server/node_modules/vitest/index.js"],
    ["ediabasd/.zig-cache/o/x"],
    ["libexec/bimmer-bridge/server/node_modules/.vitest-cache/x"],
    ["libexec/bimmer-bridge/server/node_modules/.vite-temp/x"],
  ])("refuses %s, naming it", (bad) => {
    const r = check(treeWith("bin/ediabasd", bad));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(bad);
  });
  it("passes the MCP server's own watch.js and approvalWatch.js, which are not the watch side", () => {
    const r = check(treeWith("bin/ediabasd", "libexec/bimmer-bridge/server/dist/watch.js", "libexec/bimmer-bridge/server/dist/approvalWatch.js"));
    expect(r.status, r.stderr).toBe(0);
  });
  // The MCP server's folder is server/, as the watch side's server is watch/server/: only the latter is refused.
  it("passes the MCP server's folder libexec/bimmer-bridge/server/, and refuses the watch side's server/ under watch/ beside it", () => {
    const ok = check(treeWith("bin/ediabasd", "libexec/bimmer-bridge/server/dist/index.js", "libexec/bimmer-bridge/server/package.json", "libexec/bimmer-bridge/server/node_modules/zod/index.js"));
    expect(ok.status, ok.stderr).toBe(0);
    rmSync(join(tmp, "checked"), { recursive: true, force: true });
    const bad = check(treeWith("bin/ediabasd", "libexec/bimmer-bridge/server/dist/index.js", "libexec/bimmer-bridge/watch/server/dist/index.js"));
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("libexec/bimmer-bridge/watch/server/dist/index.js");
    expect(bad.stderr).not.toContain("  libexec/bimmer-bridge/server/");
  });
  it("fails on a tree it cannot list whole, rather than judging what it could list", () => {
    const dir = treeWith("bin/ediabasd", "share/locked/x");
    chmodSync(join(dir, "share/locked"), 0o000);
    try {
      const r = check(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("could not list");
    } finally {
      chmodSync(join(dir, "share/locked"), 0o755);
    }
  });
});

describe("scripts/stage-install.sh --check-list: the same patterns over a listing on stdin (tar -tzf of a tarball)", () => {
  function checkList(listing: string) {
    const r = spawnSync("bash", [join(tree, "scripts", "stage-install.sh"), "--check-list"], { input: listing, encoding: "utf8", timeout: 20_000, env: baseEnv() });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }
  it("passes a clean listing, its folders and a runtime package's fixtures included", () => {
    const r = checkList(["bin/", "bin/ediabasd", "libexec/bimmer-bridge/server/node_modules/fast-uri/test/fixtures/", "libexec/bimmer-bridge/server/node_modules/fast-uri/test/fixtures/a.json", ""].join("\n"));
    expect(r.status, r.stderr).toBe(0);
  });
  it.each([["share/golden/x.json"], ["bin/X.dll"], ["share/fixtures/"], ["libexec/bimmer-bridge/server/node_modules/@types/node/index.d.ts"], ["libexec/bimmer-bridge/server/node_modules/.vitest-cache/"]])("refuses %s, naming it", (bad) => {
    const r = checkList(`bin/ediabasd\n${bad}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(bad);
  });
  it.each(["server", "agent", "vm-scripts", "deploy"].map((d) => [`bimmer-bridge/watch/${d}/`]))("refuses the watch side's folder %s in a listing", (bad) => {
    const r = checkList(`bin/ediabasd\n${bad}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(bad);
  });
  it("passes the MCP server's own watch.js and approvalWatch.js in a listing", () => {
    const r = checkList("bin/ediabasd\nlibexec/bimmer-bridge/server/dist/watch.js\nlibexec/bimmer-bridge/server/dist/approvalWatch.js\n");
    expect(r.status, r.stderr).toBe(0);
  });
  it("passes the MCP server's folder libexec/bimmer-bridge/server/ in a listing, and refuses watch/server/ beside it", () => {
    const ok = checkList("bin/ediabasd\nlibexec/bimmer-bridge/server/\nlibexec/bimmer-bridge/server/dist/index.js\nlibexec/bimmer-bridge/server/package.json\n");
    expect(ok.status, ok.stderr).toBe(0);
    const bad = checkList("bin/ediabasd\nlibexec/bimmer-bridge/server/dist/index.js\nlibexec/bimmer-bridge/watch/server/\n");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("libexec/bimmer-bridge/watch/server/");
    expect(bad.stderr).not.toContain("  libexec/bimmer-bridge/server/");
  });
  it("refuses an empty listing (a tarball that did not list)", () => {
    expect(checkList("").status).toBe(1);
  });
});
