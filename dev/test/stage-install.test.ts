// dev/test/stage-install.test.ts
// dev/stage-install.sh lays an already built tree out under a prefix (docs/development.md,
// "Releasing"). It runs from a copy in a fake tree under the system temp folder ({tmp}/tree/dev/),
// so its tree is the fake one: a two-line "ediabasd" and "kline", a dist/index.js, and a
// node_modules with one runtime package and three dev ones that `npm prune --omit=dev` must take
// out. Nothing in the real checkout is read or written. The launcher is run with a fake `node`
// first on PATH, which prints its environment and arguments as JSON.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const devDir = dirname(dirname(fileURLToPath(import.meta.url)));

let tmp = "";
let tree = "";
let prefix = "";
let fakeBin = "";

function put(path: string, content: string, mode?: number) {
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  writeFileSync(join(tree, path), content);
  if (mode !== undefined) chmodSync(join(tree, path), mode);
}

/** The fake built tree: what release.sh's build leaves, plus what a prefix must never hold. */
function fakeTree() {
  mkdirSync(join(tree, "dev"), { recursive: true });
  copyFileSync(join(devDir, "stage-install.sh"), join(tree, "dev", "stage-install.sh"));
  chmodSync(join(tree, "dev", "stage-install.sh"), 0o755);
  put("VERSION", "9.8.7\n");
  put("ediabasd/zig-out/bin/ediabasd", "#!/bin/sh\necho fake ediabasd\n", 0o755);
  put("kline/zig-out/bin/kline", "#!/bin/sh\necho fake kline\n", 0o755);
  for (const f of ["policy.json", "deny-reasons.json", "telegrams.json", "policy-cases.json"]) put(`policy/${f}`, "{}\n");
  put("mac-mcp/dist/index.js", "#!/usr/bin/env node\n");
  const pkg = { name: "fake-mcp", version: "9.8.7", dependencies: { dep: "1.0.0" }, devDependencies: { vitest: "1.0.0", typescript: "1.0.0", "@types/node": "1.0.0" } };
  put("mac-mcp/package.json", JSON.stringify(pkg));
  const lockPackages: Record<string, unknown> = { "": { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies } };
  lockPackages["node_modules/dep"] = { version: "1.0.0" };
  for (const d of ["vitest", "typescript", "@types/node"]) lockPackages[`node_modules/${d}`] = { version: "1.0.0", dev: true };
  put("mac-mcp/package-lock.json", JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: lockPackages }));
  for (const d of ["dep", "vitest", "typescript", "@types/node"]) put(`mac-mcp/node_modules/${d}/package.json`, JSON.stringify({ name: d, version: "1.0.0" }));
  // A runtime package's own test fixtures (as fast-uri and json-schema-traverse ship): kept.
  put("mac-mcp/node_modules/dep/test/fixtures/case.json", "{}\n");
  put("mac-mcp/src/index.ts", "// source, not shipped\n");
  put("config.local.example.json", "{}\n");
  put("config.local.json", '{"_": "the owner\'s settings, never shipped"}\n');
  put("skills/dist/bimmer-bridge.skill", "zip");
  put("LICENSE", "licence\n");
  put("NOTICE.md", "notice\n");
  put("README.md", "readme\n");
  // What a prefix must never hold.
  put("ediabasd/.zig-cache/o/x", "cache");
  put("dev/golden/x.jsonl", "{}\n");
  put("third_party/ediabaslib/a.prg", "x");
  put("engine-pin.json", "{}\n");
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "stage-install-")));
  tree = join(tmp, "tree");
  prefix = join(tmp, "prefix");
  fakeBin = join(tmp, "fake-bin");
  mkdirSync(fakeBin);
  // The fake node: its environment's two variables and its arguments, as JSON on stdout.
  writeFileSync(
    join(fakeBin, "node"),
    `#!/bin/sh\nprintf '{"EDIABASD_PATH": "%s", "EDIABAS_LOCAL_CONFIG": "%s", "argv0": "%s"}\\n' "$EDIABASD_PATH" "$EDIABAS_LOCAL_CONFIG" "$1"\n`,
  );
  chmodSync(join(fakeBin, "node"), 0o755);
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
  const r = spawnSync("bash", [join(tree, "dev", "stage-install.sh"), "--prefix", dir, ...extra], { encoding: "utf8", timeout: 60_000, env: baseEnv() });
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
  const got = JSON.parse(r.stdout) as { EDIABASD_PATH: string; EDIABAS_LOCAL_CONFIG: string; argv0: string };
  return { ...got, argv: [got.argv0] };
}

describe("dev/stage-install.sh", () => {
  it("lays out the prefix", () => {
    stageOk(prefix);
    for (const p of [
      "bin/ediabasd",
      "bin/kline",
      "bin/bimmer-bridge-mcp",
      "libexec/bimmer-bridge/VERSION",
      "libexec/bimmer-bridge/policy/policy.json",
      "libexec/bimmer-bridge/policy/deny-reasons.json",
      "libexec/bimmer-bridge/policy/telegrams.json",
      "libexec/bimmer-bridge/mac-mcp/dist/index.js",
      "libexec/bimmer-bridge/mac-mcp/package.json",
      "libexec/bimmer-bridge/mac-mcp/node_modules/dep/package.json",
      "share/bimmer-bridge/config.local.example.json",
      "share/bimmer-bridge/skills/bimmer-bridge.skill",
      "share/doc/bimmer-bridge/LICENSE",
      "share/doc/bimmer-bridge/NOTICE.md",
      "share/doc/bimmer-bridge/README.md",
    ])
      expect(existsSync(join(prefix, p)), p).toBe(true);
    for (const p of ["bin/ediabasd", "bin/kline", "bin/bimmer-bridge-mcp"]) expect(statSync(join(prefix, p)).mode & 0o111, p).toBe(0o111);
    expect(readFileSync(join(prefix, "libexec/bimmer-bridge/VERSION"), "utf8").trim()).toBe("9.8.7");
  });

  it("ships nothing it must not", () => {
    stageOk(prefix);
    const all = walk(prefix);
    // Outside node_modules/ for the names: a runtime package's own test fixtures are not ours.
    expect(all.filter((f) => /\.(dll|exe|prg|grp|pdb|jsonl|gz)$/i.test(f) || (!f.includes("/node_modules/") && /third_party|\.zig-cache|golden|fixtures|vm-(watch|agent|setup)|config\.local\.json$|engine-pin/.test(f)))).toEqual([]);
    expect(all).toContain("libexec/bimmer-bridge/mac-mcp/node_modules/dep/test/fixtures/case.json");
    expect(all.filter((f) => /node_modules\/(vitest|typescript|@types)\//.test(f))).toEqual([]);
    expect(all.filter((f) => /policy-cases|mac-mcp\/src\//.test(f))).toEqual([]);
  });

  it("stops, and leaves no prefix, when the tree would ship a recording or an assembly, even inside node_modules/", () => {
    put("mac-mcp/node_modules/dep/data/x.jsonl", "{}\n");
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

  it("refuses a prefix that already holds files, and a missing or unknown argument", () => {
    mkdirSync(prefix);
    writeFileSync(join(prefix, "keep"), "x");
    const r = stage(prefix);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not empty");
    expect(readFileSync(join(prefix, "keep"), "utf8")).toBe("x");
    const usage = spawnSync("bash", [join(tree, "dev", "stage-install.sh")], { encoding: "utf8", env: baseEnv() });
    expect(usage.status).toBe(2);
    const unknown = spawnSync("bash", [join(tree, "dev", "stage-install.sh"), "--prefix", join(tmp, "p2"), "--frob"], { encoding: "utf8", env: baseEnv() });
    expect(unknown.status).toBe(2);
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
    expect(env.argv[0]).toBe(join(realpathSync(prefix), "libexec/bimmer-bridge/mac-mcp/dist/index.js"));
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
    expect(env.argv[0]).toBe(join(prefix, "libexec/bimmer-bridge/mac-mcp/dist/index.js"));
  });
});
