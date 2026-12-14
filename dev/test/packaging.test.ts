// dev/test/packaging.test.ts
// The release's packaging, as far as a pull request can run it: the scripts .github/workflows/
// release.yml calls (dev/check-release-tag.sh, dev/make-source-archive.sh, dev/make-tarball.sh's
// refusals, dev/write-sha256sums.sh), the formula copy CI installs (dev/formula-for-archive.mjs),
// and what release.yml, Formula/bimmer-bridge.rb and NOTICE.md must say. Scripts that need a git
// repository run on a copy in one made by tempRepo.ts; everything else writes only under the
// system temp folder. Nothing here builds, tags, uploads or runs brew or gh.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempRepo, type TempRepo } from "./tempRepo.js";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

let tmp = "";
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "packaging-")));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function run(cmd: string, args: string[], o: { cwd?: string; env?: Record<string, string>; input?: string } = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, cwd: o.cwd ?? tmp, env: o.env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" }, input: o.input });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("dev/check-release-tag.sh: the tag a release is made from is v + VERSION", () => {
  function tagCheck(ref: string, version = "1.2.3") {
    const tree = join(tmp, "tree");
    mkdirSync(join(tree, "dev"), { recursive: true });
    copyFileSync(join(root, "dev/check-release-tag.sh"), join(tree, "dev/check-release-tag.sh"));
    writeFileSync(join(tree, "VERSION"), `${version}\n`);
    return run("bash", [join(tree, "dev/check-release-tag.sh"), ref]);
  }
  it("passes refs/tags/v1.2.3 for VERSION 1.2.3", () => {
    const r = tagCheck("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(0);
  });
  it.each([
    ["another version's tag", "refs/tags/v1.2.4"],
    ["a tag without the v", "refs/tags/1.2.3"],
    ["a tag with more after the version", "refs/tags/v1.2.3-rc1"],
    ["a branch named like the tag", "refs/heads/v1.2.3"],
    ["a bare name", "v1.2.3"],
    ["nothing", ""],
  ])("fails on %s, naming what it wanted", (_what, ref) => {
    const r = tagCheck(ref);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refs/tags/v1.2.3");
  });
  it("fails when VERSION is not x.y.z", () => {
    expect(tagCheck("refs/tags/v1.2", "1.2").status).toBe(1);
  });
});

describe("dev/make-source-archive.sh, on a scratch repository", () => {
  const KEEP_OUT = "/vm-watch export-ignore\n*.cs export-ignore\n";
  let repo: TempRepo;
  beforeEach(() => {
    repo = makeTempRepo("source-archive-");
    mkdirSync(join(repo.dir, "dev"));
    copyFileSync(join(root, "dev/make-source-archive.sh"), join(repo.dir, "dev/make-source-archive.sh"));
    chmodSync(join(repo.dir, "dev/make-source-archive.sh"), 0o755);
    repo.put("VERSION", "1.2.3\n");
    repo.put("README.md", "readme\n");
    repo.put("kline/src/root.zig", "// zig\n");
    repo.put(".gitattributes", KEEP_OUT);
    repo.put("vm-watch/index.ts", "// the watch side\n");
    repo.put("engine/Core/A.cs", "// .NET\n");
  });
  afterEach(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });
  function commit() {
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "scratch");
  }
  function archive(...args: string[]) {
    return run(join(repo.dir, "dev/make-source-archive.sh"), args, { cwd: repo.dir, env: repo.env });
  }
  function listing(file: string) {
    return run("tar", ["-tzf", file]).stdout.split("\n").filter(Boolean);
  }

  it("writes bimmer-bridge-VERSION.tar.gz of HEAD under bimmer-bridge-VERSION/, without what .gitattributes leaves out", () => {
    commit();
    const out = join(tmp, "out");
    const r = archive("--out", out);
    expect(r.status, r.out).toBe(0);
    const file = join(out, "bimmer-bridge-1.2.3.tar.gz");
    expect(r.stdout.trim()).toBe(file);
    const files = listing(file);
    expect(files).toContain("bimmer-bridge-1.2.3/README.md");
    expect(files).toContain("bimmer-bridge-1.2.3/kline/src/root.zig");
    expect(files.filter((f) => !f.startsWith("bimmer-bridge-1.2.3/"))).toEqual([]);
    expect(files.filter((f) => /vm-watch|\.cs$/.test(f))).toEqual([]);
  });

  it("holds HEAD, not the work tree", () => {
    commit();
    repo.put("uncommitted.txt", "x\n");
    const r = archive("--out", join(tmp, "out"));
    expect(r.status, r.out).toBe(0);
    expect(listing(join(tmp, "out", "bimmer-bridge-1.2.3.tar.gz")).filter((f) => f.includes("uncommitted"))).toEqual([]);
  });

  it("--name names the file; the folder inside is still bimmer-bridge-VERSION/", () => {
    commit();
    const r = archive("--out", join(tmp, "out"), "--name", "bimmer-bridge-1.2.3-not-a-release");
    expect(r.status, r.out).toBe(0);
    const file = join(tmp, "out", "bimmer-bridge-1.2.3-not-a-release.tar.gz");
    expect(listing(file)).toContain("bimmer-bridge-1.2.3/README.md");
  });

  it.each([
    ["a .cs file the attributes do not leave out", "tools/X.cs", "/vm-watch export-ignore\n"],
    ["a .ps1 script", "setup/install.ps1", KEEP_OUT],
    ["a BMW file", "ecu/D_MOTOR.PRG", KEEP_OUT],
    ["a path under vm-", "vm-setup/a.txt", KEEP_OUT],
    ["the submodule's folder with a file in it", "third_party/ediabaslib/a.txt", KEEP_OUT],
  ])("refuses an archive holding %s, naming it, and leaves no file", (_what, path, attributes) => {
    repo.put(".gitattributes", attributes);
    repo.put(path, "x\n");
    commit();
    const out = join(tmp, "out");
    const r = archive("--out", out);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(path);
    expect(existsSync(join(out, "bimmer-bridge-1.2.3.tar.gz"))).toBe(false);
  });

  it("is a usage error without --out, or with a name that is a path", () => {
    commit();
    expect(archive().status).toBe(2);
    expect(archive("--out", join(tmp, "out"), "--name", "a/b").status).toBe(2);
  });
});

describe("dev/make-tarball.sh refuses before it builds anything", () => {
  const script = join(root, "dev/make-tarball.sh");
  function fakeZig(version: string) {
    const bin = join(tmp, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "zig"), `#!/bin/sh\nif [ "$1" = version ]; then echo "${version}"; exit 0; fi\necho "fake zig: $*" >&2\nexit 9\n`);
    chmodSync(join(bin, "zig"), 0o755);
    return { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp };
  }
  it("is a usage error without --source and --out", () => {
    expect(run("bash", [script], { env: fakeZig("0.16.0") }).status).toBe(2);
    expect(run("bash", [script, "--source", join(tmp, "a.tar.gz")], { env: fakeZig("0.16.0") }).status).toBe(2);
  });
  it("fails on a source archive that is not there", () => {
    const r = run("bash", [script, "--source", join(tmp, "bimmer-bridge-1.2.3.tar.gz"), "--out", join(tmp, "out")], { env: fakeZig("0.16.0") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bimmer-bridge-1.2.3.tar.gz");
  });
  it("fails on a Zig that is not 0.16.0, naming both versions, and writes nothing", () => {
    writeFileSync(join(tmp, "bimmer-bridge-1.2.3.tar.gz"), "not read");
    const r = run("bash", [script, "--source", join(tmp, "bimmer-bridge-1.2.3.tar.gz"), "--out", join(tmp, "out")], { env: fakeZig("0.17.0") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("zig is 0.17.0; the release needs 0.16.0");
    expect(existsSync(join(tmp, "out"))).toBe(false);
  });
  it("fails on a source archive whose name is not bimmer-bridge-x.y.z.tar.gz", () => {
    writeFileSync(join(tmp, "source.tar.gz"), "not read");
    const r = run("bash", [script, "--source", join(tmp, "source.tar.gz"), "--out", join(tmp, "out")], { env: fakeZig("0.16.0") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("source.tar.gz");
  });
});

describe("dev/write-sha256sums.sh", () => {
  const script = join(root, "dev/write-sha256sums.sh");
  it("writes SHA256SUMS for every file in the folder, sorted, in sha256sum's format, and checks it", () => {
    const dir = join(tmp, "assets");
    mkdirSync(dir);
    writeFileSync(join(dir, "b.tar.gz"), "bbb");
    writeFileSync(join(dir, "a.skill"), "aaa");
    const r = run("bash", [script, dir]);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(dir, "SHA256SUMS"), "utf8")).toBe(`${sha256("aaa")}  a.skill\n${sha256("bbb")}  b.tar.gz\n`);
    // Again: SHA256SUMS does not list itself.
    expect(run("bash", [script, dir]).status).toBe(0);
    expect(readFileSync(join(dir, "SHA256SUMS"), "utf8")).not.toContain("SHA256SUMS");
  });
  it("fails on a folder with no file, a folder that is not there, or a subfolder (assets are flat)", () => {
    mkdirSync(join(tmp, "empty"));
    expect(run("bash", [script, join(tmp, "empty")]).status).toBe(1);
    expect(run("bash", [script, join(tmp, "nope")]).status).toBe(1);
    mkdirSync(join(tmp, "nested", "sub"), { recursive: true });
    writeFileSync(join(tmp, "nested", "a"), "a");
    const r = run("bash", [script, join(tmp, "nested")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sub");
    expect(run("bash", [script]).status).toBe(2);
  });
});

describe("dev/formula-for-archive.mjs: the formula copy CI installs from a local archive", () => {
  const script = join(root, "dev/formula-for-archive.mjs");
  it("points the copy's url at the archive by file:// and its sha256 at the archive's; nothing else changes", () => {
    const archive = join(tmp, "bimmer-bridge-0.15.0.tar.gz");
    writeFileSync(archive, "archive bytes");
    const out = join(tmp, "tap", "Formula", "bimmer-bridge.rb");
    const r = run(process.execPath, [script, join(root, "Formula/bimmer-bridge.rb"), archive, out]);
    expect(r.status, r.out).toBe(0);
    const before = read("Formula/bimmer-bridge.rb").split("\n");
    const after = readFileSync(out, "utf8").split("\n");
    expect(after.length).toBe(before.length);
    const changed = after.map((l, i) => [before[i], l]).filter(([a, b]) => a !== b);
    expect(changed).toEqual([
      [before.find((l) => l.startsWith('  url "')), `  url "file://${archive}"`],
      [before.find((l) => l.startsWith('  sha256 "')), `  sha256 "${sha256("archive bytes")}"`],
    ]);
  });
  it("fails on a formula without a top-level url followed by its sha256", () => {
    const formula = join(tmp, "f.rb");
    writeFileSync(formula, 'class X < Formula\n  url "https://x"\n  license "MIT"\nend\n');
    writeFileSync(join(tmp, "a.tar.gz"), "x");
    const r = run(process.execPath, [script, formula, join(tmp, "a.tar.gz"), join(tmp, "out.rb")]);
    expect(r.status).toBe(1);
    expect(existsSync(join(tmp, "out.rb"))).toBe(false);
  });
});

describe("Formula/bimmer-bridge.rb", () => {
  const formula = read("Formula/bimmer-bridge.rb");
  it("installs the release asset release.yml uploads, never GitHub's tag tarball, and with no hash yet fails to install", () => {
    const url = /^ {2}url "([^"]+)"$/m.exec(formula)?.[1] ?? "";
    expect(url).toMatch(/^https:\/\/github\.com\/Ryun1\/bimmer-bridge\/releases\/download\/v(\d+\.\d+\.\d+)\/bimmer-bridge-\1\.tar\.gz$/);
    expect(formula).not.toMatch(/archive\/refs\/tags|\/tarball\//);
    expect(/^ {2}sha256 "([0-9a-f]{64})"$/m.exec(formula)?.[1]).toBeDefined();
  });
  it("is GPL-3.0-only, needs node, and builds with its own Zig 0.16.0, not Homebrew's zig", () => {
    expect(formula).toContain('license "GPL-3.0-only"');
    expect(formula).toContain('depends_on "node"');
    expect(formula).not.toMatch(/depends_on "zig/);
    const zigUrls = [...formula.matchAll(/url "(https:\/\/ziglang\.org\/[^"]+)"/g)].map((m) => m[1]);
    expect(zigUrls.sort()).toEqual(
      ["aarch64-linux", "aarch64-macos", "x86_64-linux", "x86_64-macos"].map((p) => `https://ziglang.org/download/0.16.0/zig-${p}-0.16.0.tar.xz`),
    );
  });
  it("holds exactly the Zig tarballs and SHA-256 values of dev/zig-pin.json, the one place they are pinned", () => {
    const pin = JSON.parse(read("dev/zig-pin.json")) as { version: string; tarballs: Record<string, { url: string; sha256: string }> };
    expect(pin.version).toBe("0.16.0");
    const inFormula = [...formula.matchAll(/url "(https:\/\/ziglang\.org\/[^"]+)"\n\s+sha256 "([0-9a-f]{64})"/g)].map((m) => `${m[1]} ${m[2]}`).sort();
    expect(inFormula).toEqual(Object.values(pin.tarballs).map((t) => `${t.url} ${t.sha256}`).sort());
    // dev/linux-suite.sh reads the pin rather than holding a copy.
    expect(read("dev/linux-suite.sh")).not.toMatch(/[0-9a-f]{64}/);
    expect(read("dev/linux-suite.sh")).toContain("dev/zig-pin.json");
  });
  it("stages with the prefix written in and Homebrew's node by its path", () => {
    expect(formula).toMatch(/"dev\/stage-install\.sh", "--prefix", prefix, "--absolute",\s+"--node", Formula\["node"\]\.opt_bin\/"node"/);
  });
});

describe(".github/workflows/release.yml", () => {
  const yml = read(".github/workflows/release.yml");
  const top = (key: string) => {
    const m = new RegExp(`^${key}:\\n((?:[ #].*\\n|\\n)*)`, "m").exec(yml);
    return m?.[1] ?? "";
  };
  const jobNames = [...top("jobs").matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1] ?? "");
  const job = (name: string) => {
    const body = top("jobs");
    const start = body.indexOf(`  ${name}:\n`);
    const rest = body.slice(start + name.length + 4);
    const next = rest.search(/^ {2}[a-z0-9-]+:$/m);
    return next < 0 ? rest : rest.slice(0, next);
  };
  it("runs on a pushed v* tag only", () => {
    expect(top("on").replace(/#.*$/gm, "").trim()).toBe("push:\n    tags: ['v*']");
    expect(yml).not.toMatch(/workflow_dispatch|pull_request|schedule|workflow_run|repository_dispatch/);
  });
  it("reads only, but in its last job, which alone may write contents", () => {
    expect(top("permissions").trim()).toBe("contents: read");
    expect(jobNames.length).toBeGreaterThanOrEqual(3);
    const last = jobNames[jobNames.length - 1] ?? "";
    expect(job(last)).toMatch(/permissions:\n\s+contents: write/);
    expect(yml.match(/contents: write/g)?.length).toBe(1);
  });
  it("checks the tag against VERSION first in every job, and gives every job a time limit", () => {
    for (const name of jobNames) {
      const body = job(name);
      expect(body, name).toMatch(/timeout-minutes: \d+/);
      const steps = body.slice(body.indexOf("steps:"));
      const firstRun = /run: (.*)/.exec(steps)?.[1];
      expect(firstRun, name).toBe('dev/check-release-tag.sh "$GITHUB_REF"');
    }
  });
  it("creates a draft, never published and never over an existing release, with no secret but its own token", () => {
    expect(yml).toMatch(/gh release create [^\n]*--draft/);
    expect(yml).not.toMatch(/gh release (edit|upload|delete)|--draft=false|--latest|--clobber/);
    expect([...yml.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1])).toEqual(["GITHUB_TOKEN"]);
  });
  it("builds the aarch64 tarball on ubuntu-24.04-arm, and gets its Zig from dev/fetch-zig.sh", () => {
    expect(yml).toContain("ubuntu-24.04-arm");
    expect(yml).toContain('dev/fetch-zig.sh "$RUNNER_TEMP/zig" >> "$GITHUB_PATH"');
  });
  it("makes every file it uploads with a script a pull request runs", () => {
    for (const s of ["dev/make-source-archive.sh", "dev/make-tarball.sh", "dev/write-sha256sums.sh", "dev/fetch-zig.sh"]) {
      expect(yml, s).toContain(s);
      expect(read(".github/workflows/ci.yml"), s).toContain(s);
    }
  });
});

describe("NOTICE.md", () => {
  const notice = read("NOTICE.md");
  it("counts the runtime packages an install carries, by licence, as mac-mcp/package-lock.json has them", () => {
    const lock = JSON.parse(read("mac-mcp/package-lock.json")) as { packages: Record<string, { dev?: boolean; devOptional?: boolean; license?: string }> };
    const counts = new Map<string, number>();
    let total = 0;
    for (const [path, p] of Object.entries(lock.packages)) {
      if (path === "" || p.dev || p.devOptional) continue;
      total += 1;
      const kind = p.license ?? "(none)";
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    for (const [kind, n] of counts) expect(notice, kind).toMatch(new RegExp(`^\\| ${kind.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| ${n} \\|$`, "m"));
    expect(notice).toContain(`${total} package folders`);
    expect([...notice.matchAll(/^\| ([^|]+) \| \d+ \|$/gm)].map((m) => m[1]?.trim()).sort()).toEqual([...counts.keys()].sort());
  });
  it("names the submodule's pinned commit", () => {
    const pinned = run("git", ["ls-tree", "HEAD", "third_party/ediabaslib"], { cwd: root }).stdout.split(/\s+/)[2];
    expect(pinned).toMatch(/^[0-9a-f]{40}$/);
    expect(notice).toContain(pinned);
  });
});

describe("the actions every workflow uses", () => {
  const workflows = run("git", ["ls-files", ".github/workflows/"], { cwd: root }).stdout.split("\n").filter((f) => /\.ya?ml$/.test(f));
  const uses = (file: string) => [...read(file).matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((m) => m[1] ?? "");
  it("reads the workflows", () => {
    expect(workflows).toContain(".github/workflows/ci.yml");
    expect(workflows).toContain(".github/workflows/release.yml");
  });
  it("pins every action outside actions/* to a full commit SHA, never a tag", () => {
    for (const file of workflows)
      for (const u of uses(file).filter((u) => !u.startsWith("actions/"))) expect(u, `${file}: ${u}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });
  it("pins the first-party actions/* by major version, as before", () => {
    for (const file of workflows) for (const u of uses(file).filter((u) => u.startsWith("actions/"))) expect(u, `${file}: ${u}`).toMatch(/^actions\/[\w.-]+@v\d+$/);
  });
  it("release.yml uses no action outside actions/* at all", () => {
    const all = uses(".github/workflows/release.yml");
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((u) => !u.startsWith("actions/"))).toEqual([]);
  });
});

describe("dev/fetch-zig.sh, on a local stand-in tarball (file://)", () => {
  const script = join(root, "dev/fetch-zig.sh");
  const platform = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "macos" : "linux"}`;
  /** A tarball holding zig-<platform>-9.9.9/zig, which reports `reports`; and a pin naming it with `sha`. */
  function standIn(o: { reports?: string; sha?: string } = {}) {
    const src = join(tmp, "src");
    const stem = `zig-${platform}-9.9.9`;
    mkdirSync(join(src, stem), { recursive: true });
    writeFileSync(join(src, stem, "zig"), `#!/bin/sh\n[ "$1" = version ] && echo ${o.reports ?? "9.9.9"}\n`);
    chmodSync(join(src, stem, "zig"), 0o755);
    const tarball = join(tmp, `${stem}.tar.xz`);
    const t = run("tar", ["-cJf", tarball, "-C", src, stem]);
    expect(t.status, t.out).toBe(0);
    const tarballs = { [platform]: { url: `file://${tarball}`, sha256: o.sha ?? sha256(readFileSync(tarball)) } };
    writeFileSync(join(tmp, "pin.json"), JSON.stringify({ version: "9.9.9", tarballs }));
    return { PATH: process.env.PATH ?? "/usr/bin:/bin", ZIG_PIN_JSON: join(tmp, "pin.json") };
  }
  it("unpacks the pinned tarball after its SHA-256 checks, and prints the folder of zig", () => {
    const r = run("bash", [script, join(tmp, "zig")], { env: standIn() });
    expect(r.status, r.out).toBe(0);
    const dir = join(tmp, "zig", `zig-${platform}-9.9.9`);
    expect(r.stdout).toBe(`${dir}\n`);
    expect(existsSync(join(dir, "zig"))).toBe(true);
    expect(existsSync(join(tmp, "zig", `zig-${platform}-9.9.9.tar.xz`))).toBe(false);
  });
  it("fails on a SHA-256 that is not the pin's, unpacking nothing", () => {
    const r = run("bash", [script, join(tmp, "zig")], { env: standIn({ sha: "0".repeat(64) }) });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nothing was unpacked");
    expect(existsSync(join(tmp, "zig", `zig-${platform}-9.9.9`))).toBe(false);
    expect(r.stdout).toBe("");
  });
  it("fails when the zig it unpacked reports another version", () => {
    const r = run("bash", [script, join(tmp, "zig")], { env: standIn({ reports: "9.9.8" }) });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("reports 9.9.8, not 9.9.9");
  });
  it("fails on a pin with nothing for this platform, and is a usage error without a folder", () => {
    writeFileSync(join(tmp, "pin.json"), JSON.stringify({ version: "9.9.9", tarballs: {} }));
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", ZIG_PIN_JSON: join(tmp, "pin.json") };
    expect(run("bash", [script, join(tmp, "zig")], { env }).status).toBe(1);
    expect(run("bash", [script], { env }).status).toBe(2);
  });
});
