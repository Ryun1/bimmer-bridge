// tools/test/packaging.test.ts
// The release's packaging, as far as a pull request can run it: the scripts .github/workflows/
// release.yml calls (scripts/check-release-tag.sh, scripts/check-ci-passed.sh, scripts/make-source-archive.sh, scripts/make-tarball.sh's
// refusals, scripts/write-sha256sums.sh), the formula copy CI installs (scripts/formula-for-archive.mjs),
// and what release.yml, Formula/bimmer-bridge.rb and NOTICE.md must say. Scripts that need a git
// repository run on a copy in one made by tempRepo.ts; everything else writes only under the
// system temp folder. Nothing here builds, tags, uploads or runs brew or the real gh.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

describe("scripts/check-release-tag.sh: the tag a release is made from is v + VERSION, on a commit of main", () => {
  // A repository as release.yml's checkout leaves it (fetch-depth: 0): the script and VERSION in
  // one commit on main, refs/remotes/origin/main at it, and the tag v1.2.3 on it.
  let repo: TempRepo;
  const script = () => join(repo.dir, "scripts/check-release-tag.sh");
  const check = (ref: string) => run("bash", [script(), ref], { env: repo.env });
  const commit = (subject: string) => {
    repo.git("commit", "-q", "--allow-empty", "-m", subject);
    return repo.git("rev-parse", "HEAD");
  };
  function start(version = "1.2.3") {
    repo = makeTempRepo("release-tag-");
    mkdirSync(join(repo.dir, "scripts"));
    copyFileSync(join(root, "scripts/check-release-tag.sh"), script());
    repo.put("VERSION", `${version}\n`);
    repo.git("add", "VERSION", "scripts/check-release-tag.sh");
    const first = commit("first");
    repo.git("update-ref", "refs/remotes/origin/main", first);
    return first;
  }
  afterEach(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });

  it("passes refs/tags/v1.2.3 for VERSION 1.2.3 when the tag is on origin/main's last commit", () => {
    const first = start();
    repo.git("tag", "v1.2.3", first);
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(0);
  });
  it("passes an annotated tag on an older commit of origin/main", () => {
    const first = start();
    repo.git("tag", "-a", "-m", "the release", "v1.2.3", first);
    repo.git("update-ref", "refs/remotes/origin/main", commit("main went on"));
    const r = check("refs/tags/v1.2.3");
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
    // Every one of these refs exists, on main: the name alone is refused.
    const first = start();
    for (const tag of ["v1.2.3", "v1.2.4", "1.2.3", "v1.2.3-rc1"]) repo.git("tag", tag, first);
    repo.git("branch", "v1.2.3", first);
    const r = check(ref);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refs/tags/v1.2.3");
  });
  it("fails when VERSION is not x.y.z", () => {
    const first = start("1.2");
    repo.git("tag", "v1.2", first);
    const r = check("refs/tags/v1.2");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("VERSION is not x.y.z");
  });
  it("fails when the tag's commit is not on origin/main, naming the commit and main", () => {
    start();
    // A commit main never got: made after origin/main was set, and origin/main is not moved.
    const side = commit("never merged");
    repo.git("tag", "v1.2.3", side);
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain(side.slice(0, 12));
    expect(r.stderr).toContain("is not on origin/main");
  });
  it("fails when the tag's commit reached main only inside a merged branch: main never pointed at it", () => {
    start();
    repo.git("checkout", "-q", "-b", "side");
    const side = commit("on the branch");
    repo.git("checkout", "-q", "main");
    commit("main went on meanwhile");
    repo.git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
    repo.git("tag", "v1.2.3", side);
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain(side.slice(0, 12));
    expect(r.stderr).toContain("is not on origin/main");
    // The merge commit itself is a commit of main.
    repo.git("tag", "-f", "v1.2.3", "HEAD");
    expect(check("refs/tags/v1.2.3").status).toBe(0);
  });
  it("fails when main has been rewound to before the tag's commit", () => {
    const first = start();
    repo.git("tag", "v1.2.3", commit("the release"));
    repo.git("update-ref", "refs/remotes/origin/main", first);
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain("is not on origin/main");
  });
  it("fails when the checkout has no origin/main, saying what the checkout must fetch", () => {
    const first = start();
    repo.git("tag", "v1.2.3", first);
    repo.git("update-ref", "-d", "refs/remotes/origin/main");
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain("refs/remotes/origin/main");
    expect(r.stderr).toContain("fetch-depth: 0");
  });
  it("fails when the tag is not in the checkout", () => {
    start();
    const r = check("refs/tags/v1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain("refs/tags/v1.2.3 is not in this checkout");
  });
  it("fails outside a git repository", () => {
    start();
    const bare = join(tmp, "tree");
    mkdirSync(join(bare, "scripts"), { recursive: true });
    copyFileSync(script(), join(bare, "scripts/check-release-tag.sh"));
    writeFileSync(join(bare, "VERSION"), "1.2.3\n");
    // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder.
    const r = run("bash", [join(bare, "scripts/check-release-tag.sh"), "refs/tags/v1.2.3"], { env: { ...repo.env, GIT_CEILING_DIRECTORIES: tmp } });
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain("is not a git checkout");
  });
});

describe("scripts/make-source-archive.sh, on a scratch repository", () => {
  const KEEP_OUT = "/watch export-ignore\n*.cs export-ignore\n";
  let repo: TempRepo;
  beforeEach(() => {
    repo = makeTempRepo("source-archive-");
    mkdirSync(join(repo.dir, "scripts"));
    copyFileSync(join(root, "scripts/make-source-archive.sh"), join(repo.dir, "scripts/make-source-archive.sh"));
    chmodSync(join(repo.dir, "scripts/make-source-archive.sh"), 0o755);
    repo.put("VERSION", "1.2.3\n");
    repo.put("README.md", "readme\n");
    repo.put("kline/src/root.zig", "// zig\n");
    repo.put(".gitattributes", KEEP_OUT);
    repo.put("watch/server/index.ts", "// the watch side\n");
    repo.put("reference/engine/Core/A.cs", "// .NET\n");
  });
  afterEach(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });
  function commit() {
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "scratch");
  }
  function archive(...args: string[]) {
    return run(join(repo.dir, "scripts/make-source-archive.sh"), args, { cwd: repo.dir, env: repo.env });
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
    expect(files.filter((f) => /\/watch\/|\.cs$/.test(f))).toEqual([]);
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
    ["a .cs file the attributes do not leave out", "tools/X.cs", "/watch export-ignore\n"],
    ["a .ps1 script", "setup/install.ps1", KEEP_OUT],
    ["a BMW file", "ecu/D_MOTOR.PRG", KEEP_OUT],
    ["a path under vm-", "vm-setup/a.txt", KEEP_OUT],
    // The watch side's four folders, when the attributes do not leave them out.
    ...["server", "agent", "vm-scripts", "deploy"].map((d): [string, string, string] => [`a path under watch/${d}/`, `watch/${d}/a.txt`, "*.cs export-ignore\n"]),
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

  it("does not take the MCP server's own watch.js or approvalWatch.js for the watch side", () => {
    repo.put("server/dist/watch.js", "x\n");
    repo.put("server/dist/approvalWatch.js", "x\n");
    commit();
    const r = archive("--out", join(tmp, "out"));
    expect(r.status, r.out).toBe(0);
    const files = listing(join(tmp, "out", "bimmer-bridge-1.2.3.tar.gz"));
    expect(files).toContain("bimmer-bridge-1.2.3/server/dist/watch.js");
    expect(files).toContain("bimmer-bridge-1.2.3/server/dist/approvalWatch.js");
  });

  it("is a usage error without --out, or with a name that is a path", () => {
    commit();
    expect(archive().status).toBe(2);
    expect(archive("--out", join(tmp, "out"), "--name", "a/b").status).toBe(2);
  });
});

describe("scripts/make-tarball.sh checks the unpacked tree for every entry stage-install.sh requires", () => {
  it("each server/dist/*.js in stage-install.sh's required list (the server, the OBD CLI, the OBD recorder) is checked in the unpacked tarball", () => {
    const list = /^required=\(\n([\s\S]*?)^\)/m.exec(read("scripts/stage-install.sh"))?.[1] ?? "";
    const entries = list.split("\n").map((l) => l.trim()).filter((l) => /^server\/dist\/.+\.js$/.test(l));
    expect(entries.sort()).toEqual(["server/dist/index.js", "server/dist/obdlog.js", "server/dist/obdlogd.js"]);
    const tarball = read("scripts/make-tarball.sh");
    for (const e of entries) expect(tarball, e).toContain(`libexec/bimmer-bridge/${e}`);
  });
});

describe("scripts/make-tarball.sh and the obd-ble helper, macOS only", () => {
  const tarball = read("scripts/make-tarball.sh");
  it("needs swiftc as xcrun finds it on macOS (/usr/bin/swiftc is a shim that is there without the Command Line Tools)", () => {
    // xcrun's own stderr follows the message: it also fails with Xcode there but its licence not accepted.
    expect(tarball).toMatch(/^if \[ "\$os" = macos \]; then\n(?: {2}#.*\n)* {2}if ! xcrun_err="\$\(xcrun --find swiftc 2>&1 >\/dev\/null\)"; then\n {4}echo "make-tarball\.sh: swiftc not found[^"\n]*xcode-select --install[^"\n]*" >&2\n {4}\[ -z "\$xcrun_err" \] \|\| echo "\$xcrun_err" >&2\n {4}exit 1\n {2}fi\nfi$/m);
    expect(tarball).not.toContain("command -v swiftc");
  });
  it("builds the helper on macOS only, before staging, and checks libexec/bimmer-bridge/obd-ble (never bin/) in the unpacked tree on macOS only", () => {
    const build = /^if \[ "\$os" = macos \]; then\n {2}step "[^"\n]*"\n {2}"\$src\/obd-ble\/build\.sh"\nfi$/m.exec(tarball);
    expect(build, "the build, under if macos").not.toBeNull();
    expect(build!.index).toBeLessThan(tarball.indexOf('scripts/stage-install.sh" --prefix'));
    expect(tarball).toMatch(/^if \[ "\$os" = macos \]; then\n {2}\[ -x "\$u\/libexec\/bimmer-bridge\/obd-ble" \] \|\| die "the unpacked tree has no executable libexec\/bimmer-bridge\/obd-ble"\n {2}\[ ! -e "\$u\/bin\/obd-ble" \] \|\| die "[^"\n]*"\nfi$/m);
  });
});

describe("scripts/make-tarball.sh refuses before it builds anything", () => {
  const script = join(root, "scripts/make-tarball.sh");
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

describe("scripts/write-sha256sums.sh", () => {
  const script = join(root, "scripts/write-sha256sums.sh");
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

describe("scripts/write-sha256sums.sh --each and --check-each: a .sha256 beside each artifact between jobs", () => {
  const script = join(root, "scripts/write-sha256sums.sh");
  function assets() {
    const dir = join(tmp, "assets");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.skill"), "aaa");
    writeFileSync(join(dir, "b.tar.gz"), "bbb");
    return dir;
  }
  it("--each writes <file>.sha256 beside each file, in sha256sum's format, and --check-each passes them", () => {
    const dir = assets();
    const r = run("bash", [script, "--each", dir]);
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(join(dir, "a.skill.sha256"), "utf8")).toBe(`${sha256("aaa")}  a.skill\n`);
    expect(readFileSync(join(dir, "b.tar.gz.sha256"), "utf8")).toBe(`${sha256("bbb")}  b.tar.gz\n`);
    const c = run("bash", [script, "--check-each", dir]);
    expect(c.status, c.out).toBe(0);
  });
  it("--check-each fails on a changed byte, naming the file", () => {
    const dir = assets();
    expect(run("bash", [script, "--each", dir]).status).toBe(0);
    writeFileSync(join(dir, "b.tar.gz"), "bbB");
    const r = run("bash", [script, "--check-each", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("b.tar.gz");
  });
  it("--check-each fails on a file without its .sha256, and on a .sha256 without its file", () => {
    const dir = assets();
    expect(run("bash", [script, "--each", dir]).status).toBe(0);
    writeFileSync(join(dir, "c.skill"), "ccc");
    const extra = run("bash", [script, "--check-each", dir]);
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain("c.skill");
    rmSync(join(dir, "c.skill"));
    rmSync(join(dir, "a.skill"));
    const missing = run("bash", [script, "--check-each", dir]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("a.skill");
  });
  it("--check-each fails on a .sha256 that names another file", () => {
    const dir = assets();
    writeFileSync(join(dir, "a.skill.sha256"), `${sha256("bbb")}  b.tar.gz\n`);
    writeFileSync(join(dir, "b.tar.gz.sha256"), `${sha256("bbb")}  b.tar.gz\n`);
    expect(run("bash", [script, "--check-each", dir]).status).toBe(1);
  });
  it("SHA256SUMS is refused while a .sha256 is still in the folder", () => {
    const dir = assets();
    expect(run("bash", [script, "--each", dir]).status).toBe(0);
    const r = run("bash", [script, dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".sha256");
    expect(existsSync(join(dir, "SHA256SUMS"))).toBe(false);
  });
});

describe("scripts/check-release-assets.sh: the last job's downloads, checked before SHA256SUMS", () => {
  /** A tree holding the script, write-sha256sums.sh, VERSION 1.2.3 and two skills; and an assets
   *  folder holding exactly what the release wants, each with its .sha256. */
  function setUp() {
    const tree = join(tmp, "tree");
    mkdirSync(join(tree, "scripts"), { recursive: true });
    for (const f of ["scripts/check-release-assets.sh", "scripts/write-sha256sums.sh"]) copyFileSync(join(root, f), join(tree, f));
    writeFileSync(join(tree, "VERSION"), "1.2.3\n");
    for (const s of ["one", "two"]) {
      mkdirSync(join(tree, "skills", s), { recursive: true });
      writeFileSync(join(tree, "skills", s, "SKILL.md"), "x");
    }
    mkdirSync(join(tree, "skills", "evals"));
    const dir = join(tmp, "assets");
    mkdirSync(dir);
    for (const f of ["bimmer-bridge-1.2.3.tar.gz", "bimmer-bridge-1.2.3-linux-x86_64.tar.gz", "bimmer-bridge-1.2.3-linux-aarch64.tar.gz", "one.skill", "two.skill"]) {
      writeFileSync(join(dir, f), `bytes of ${f}`);
      writeFileSync(join(dir, `${f}.sha256`), `${sha256(`bytes of ${f}`)}  ${f}\n`);
    }
    const check = () => run("bash", [join(tree, "scripts/check-release-assets.sh"), dir]);
    return { tree, dir, check };
  }
  it("passes the exact set, each matching its .sha256, and leaves only the assets", () => {
    const { dir, check } = setUp();
    const r = check();
    expect(r.status, r.out).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(
      ["bimmer-bridge-1.2.3-linux-aarch64.tar.gz", "bimmer-bridge-1.2.3-linux-x86_64.tar.gz", "bimmer-bridge-1.2.3.tar.gz", "one.skill", "two.skill"],
    );
  });
  it("fails on a missing asset, naming it, and removes nothing", () => {
    const { dir, check } = setUp();
    rmSync(join(dir, "bimmer-bridge-1.2.3-linux-aarch64.tar.gz"));
    rmSync(join(dir, "bimmer-bridge-1.2.3-linux-aarch64.tar.gz.sha256"));
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bimmer-bridge-1.2.3-linux-aarch64.tar.gz");
    expect(existsSync(join(dir, "one.skill.sha256"))).toBe(true);
  });
  it("fails on an extra file, even one with its own .sha256, naming it", () => {
    const { dir, check } = setUp();
    writeFileSync(join(dir, "stale.skill"), "s");
    writeFileSync(join(dir, "stale.skill.sha256"), `${sha256("s")}  stale.skill\n`);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("stale.skill");
  });
  it("fails on one changed byte, naming the file", () => {
    const { dir, check } = setUp();
    writeFileSync(join(dir, "bimmer-bridge-1.2.3.tar.gz"), "bytes of bimmer-bridge-1.2.3.tar.gX");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("bimmer-bridge-1.2.3.tar.gz");
  });
  it("fails on an empty asset even when its own .sha256 matches, naming it, and removes nothing", () => {
    const { dir, check } = setUp();
    writeFileSync(join(dir, "two.skill"), "");
    writeFileSync(join(dir, "two.skill.sha256"), `${sha256("")}  two.skill\n`);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("empty (0 bytes) in");
    expect(r.stderr).toContain("two.skill");
    expect(existsSync(join(dir, "one.skill.sha256"))).toBe(true);
  });
  it("fails on an asset without its .sha256", () => {
    const { dir, check } = setUp();
    rmSync(join(dir, "two.skill.sha256"));
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("two.skill");
  });
  it("is a usage error without a folder", () => {
    const { tree } = setUp();
    expect(run("bash", [join(tree, "scripts/check-release-assets.sh")]).status).toBe(2);
  });
});

describe("scripts/make-skill-files.sh: the .skill files a release uploads, one per skill", () => {
  it("builds each skill's .skill into --out and copies nothing else from skills/dist/", () => {
    const tree = join(tmp, "tree");
    mkdirSync(join(tree, "scripts"), { recursive: true });
    mkdirSync(join(tree, "skills", "dist"), { recursive: true });
    copyFileSync(join(root, "scripts/make-skill-files.sh"), join(tree, "scripts/make-skill-files.sh"));
    copyFileSync(join(root, "skills/install.sh"), join(tree, "skills/install.sh"));
    for (const s of ["one", "two"]) {
      mkdirSync(join(tree, "skills", s));
      writeFileSync(join(tree, "skills", s, "SKILL.md"), `skill ${s}`);
    }
    writeFileSync(join(tree, "skills", "dist", "stale.skill"), "old");
    const out = join(tmp, "out");
    const r = run("bash", [join(tree, "scripts/make-skill-files.sh"), "--out", out], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(tmp, "home") } });
    expect(r.status, r.out).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["one.skill", "two.skill"]);
    const listed = run("unzip", ["-Z1", join(out, "one.skill")]);
    expect(listed.stdout.split("\n").filter(Boolean)).toEqual(["one/", "one/SKILL.md"]);
    expect(existsSync(join(tmp, "home"))).toBe(false);
  });
  it("is a usage error without --out", () => {
    expect(run("bash", [join(root, "scripts/make-skill-files.sh")]).status).toBe(2);
  });
});

describe("scripts/check-ci-passed.sh: the commit a release is made from has a successful CI run", () => {
  const script = join(root, "scripts/check-ci-passed.sh");
  let repo: TempRepo;
  let head = "";
  let bin = "";
  type Run = { id: number; event: string; status: string; conclusion: string | null; head_sha: string };
  const ciRun = (o: Partial<Run> = {}): Run => ({ id: 1, event: "push", status: "completed", conclusion: "success", head_sha: head, ...o });
  const runs = (...list: Run[]) => ({ total_count: list.length, workflow_runs: list });
  beforeEach(() => {
    repo = makeTempRepo("ci-passed-");
    repo.git("commit", "-q", "--allow-empty", "-m", "release");
    head = repo.git("rev-parse", "HEAD");
    // An annotated tag: its own object is not the commit the runs are listed by.
    repo.git("tag", "-a", "-m", "the release", "v1.2.3");
    bin = join(tmp, "bin");
    mkdirSync(bin);
    // The stub gh keeps its arguments, prints $GH_ANSWER and exits $GH_EXIT.
    writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "$*" >> "$GH_LOG"\nif [ "${GH_EXIT:-0}" != 0 ]; then echo "gh: HTTP 403" >&2; exit "$GH_EXIT"; fi\nprintf "%s" "$GH_ANSWER"\n');
    chmodSync(join(bin, "gh"), 0o755);
  });
  afterEach(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });
  const log = () => (existsSync(join(tmp, "gh.log")) ? readFileSync(join(tmp, "gh.log"), "utf8") : "");
  /** The script on the scratch repository, with `answer` as what GitHub says. */
  const check = (answer: unknown, env: Record<string, string> = {}, ref = "refs/tags/v1.2.3") => {
    mkdirSync(join(repo.dir, "scripts"), { recursive: true });
    copyFileSync(script, join(repo.dir, "scripts/check-ci-passed.sh"));
    return run("bash", [join(repo.dir, "scripts/check-ci-passed.sh"), ref], {
      env: {
        ...repo.env,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GITHUB_REPOSITORY: "owner/repo",
        GH_LOG: join(tmp, "gh.log"),
        GH_ANSWER: typeof answer === "string" ? answer : JSON.stringify(answer),
        ...env,
      },
    });
  };

  it("passes on a successful push run, asking for ci.yml's runs of the tag's commit", () => {
    const r = check(runs(ciRun({ id: 7 })));
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain("CI run 7");
    expect(log().trim()).toBe(`api repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${head}&per_page=100`);
  });
  it("passes on a successful manual run beside a cancelled push run", () => {
    const r = check(runs(ciRun({ id: 7, conclusion: "cancelled" }), ciRun({ id: 8, event: "workflow_dispatch" })));
    expect(r.status, r.out).toBe(0);
  });
  it("a scheduled run neither stands in for the push's nor hides it", () => {
    const failed = check(runs(ciRun({ id: 9, event: "schedule" }), ciRun({ id: 7, conclusion: "failure" })));
    expect(failed.status, failed.out).toBe(1);
    expect(failed.stderr).toContain("9 schedule success, 7 push failure");
    const passed = check(runs(ciRun({ id: 9, event: "schedule", conclusion: "failure" }), ciRun({ id: 7 })));
    expect(passed.status, passed.out).toBe(0);
    expect(passed.stdout).toContain("CI run 7 (push)");
  });
  it.each<[string, Partial<Run>, string]>([
    ["failed", { conclusion: "failure" }, "push failure"],
    ["was cancelled", { conclusion: "cancelled" }, "push cancelled"],
    ["is not finished", { status: "in_progress", conclusion: null }, "push in_progress"],
    // A pull request's run can leave jobs out, and tests its merge into main, not this commit.
    ["is a pull request's", { event: "pull_request" }, "pull_request success"],
    // The weekly run is for finding drift: a release needs the push's run or a manual one.
    ["is a scheduled one", { event: "schedule" }, "schedule success"],
    ["is another commit's", { head_sha: "0".repeat(40) }, "none"],
  ])("fails when the only run %s, saying what it found", (_what, o, found) => {
    const r = check(runs(ciRun(o)));
    expect(r.status, r.out).toBe(1);
    expect(r.stderr).toContain(`commit ${head.slice(0, 12)} has no successful CI run`);
    expect(r.stderr).toContain(found);
  });
  it("fails when there is no run, when gh fails and when its answer is not a list of runs", () => {
    expect(check(runs()).status).toBe(1);
    const refused = check(runs(ciRun()), { GH_EXIT: "1" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("could not ask GitHub");
    for (const bad of ["", "not json", "null", {}, { workflow_runs: null }]) {
      const r = check(bad);
      expect(r.status, JSON.stringify(bad)).toBe(1);
      expect(r.stderr).toContain("is not a list of runs");
    }
  }, 30_000);
  it("fails on a ref that is not in the checkout, and with no GITHUB_REPOSITORY, asking nothing", () => {
    expect(check(runs(ciRun()), {}, "refs/tags/v9.9.9").status).toBe(1);
    expect(check(runs(ciRun()), { GITHUB_REPOSITORY: "" }).status).toBe(1);
    expect(log()).toBe("");
  });
});

describe("scripts/formula-for-archive.mjs: the formula copy CI installs from a local archive", () => {
  const script = join(root, "scripts/formula-for-archive.mjs");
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
  it("installs the release asset release.yml uploads, never GitHub's tag tarball, by a SHA-256 that is all zeros only while its header says no release exists", () => {
    const url = /^ {2}url "([^"]+)"$/m.exec(formula)?.[1] ?? "";
    expect(url).toMatch(/^https:\/\/github\.com\/Ryun1\/bimmer-bridge\/releases\/download\/v(\d+\.\d+\.\d+)\/bimmer-bridge-\1\.tar\.gz$/);
    expect(formula).not.toMatch(/archive\/refs\/tags|\/tarball\//);
    const sha = /^ {2}sha256 "([0-9a-f]{64})"$/m.exec(formula)?.[1];
    expect(sha, "a top-level sha256 of 64 hex digits").toBeDefined();
    const header = formula.slice(0, formula.indexOf("class BimmerBridge"));
    if (sha === "0".repeat(64)) expect(header).toMatch(/^# No release .* exists yet: .*\n# and sha256 is all zeros/m);
    else expect(header).not.toMatch(/all zeros/);
  });
  // This repository is the tap, so main's formula is what `brew install` runs: a version bump leaves it
  // on the last published release, and url and sha256 move together once the new one is published.
  it("names a release no newer than VERSION, and is no part of the version bump in the release steps", () => {
    const parts = (v: string) => v.trim().split(".").map(Number) as [number, number, number];
    const a = parts(/\/v(\d+\.\d+\.\d+)\//.exec(formula)?.[1] ?? "");
    const b = parts(read("VERSION"));
    expect(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).toBeLessThanOrEqual(0);
    const dev = read("docs/development.md").replace(/\s+/g, " ");
    expect(dev).not.toMatch(/the version in the formula's `url`/);
    // In both lists of the release's steps.
    expect(dev.match(/the formula's `url` and `sha256` together/g)).toHaveLength(2);
    // The header names no version, which that commit would leave stale.
    const header = formula.slice(0, formula.indexOf("class BimmerBridge"));
    expect(header).toContain("a version bump changes neither");
    expect(header).not.toMatch(/\d+\.\d+\.\d+/);
  });
  it("has a desc of at most 80 characters, and points its caveats at the opt_ paths, which survive an upgrade", () => {
    const desc = /^ {2}desc "([^"]*)"$/m.exec(formula)?.[1] ?? "";
    expect(desc.length).toBeGreaterThan(0);
    expect(desc.length).toBeLessThanOrEqual(80);
    const caveats = formula.slice(formula.indexOf("  def caveats"), formula.indexOf("  test do"));
    expect(caveats).toContain("#{opt_pkgshare}/config.local.example.json");
    expect(caveats).not.toMatch(/#\{(pkgshare|bin|prefix|libexec)\}/);
  });
  it("names the one kline test that skips in Homebrew's build sandbox, as scripts/skips.json does", () => {
    const pins = JSON.parse(read("scripts/skips.json")) as { kline: { macos: { conditional?: { at: string }[] } } };
    expect(pins.kline.macos.conditional?.map((c) => c.at)).toEqual([expect.stringMatching(/^kline\/src\/cable_state\.zig:\d+$/)]);
    expect(formula).toContain('"checking the state does not open the device"');
  });
  it("installs the npm packages without running their install scripts, as make-tarball.sh and release.sh do", () => {
    const formulaCi = formula.split("\n").filter((l) => /"npm", "ci"/.test(l));
    expect(formulaCi.length).toBe(1);
    expect(formulaCi[0]).toContain('"--ignore-scripts"');
    for (const f of ["scripts/make-tarball.sh", "scripts/release.sh"]) {
      const lines = read(f).split("\n").filter((l) => /npm ci\b/.test(l) && !/^\s*#/.test(l));
      expect(lines.length, f).toBeGreaterThan(0);
      for (const l of lines) expect(l, f).toContain("npm ci --ignore-scripts");
    }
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
  it("holds exactly the Zig tarballs and SHA-256 values of scripts/zig-pin.json, the one place they are pinned", () => {
    const pin = JSON.parse(read("scripts/zig-pin.json")) as { version: string; tarballs: Record<string, { url: string; sha256: string }> };
    expect(pin.version).toBe("0.16.0");
    const inFormula = [...formula.matchAll(/url "(https:\/\/ziglang\.org\/[^"]+)"\n\s+sha256 "([0-9a-f]{64})"/g)].map((m) => `${m[1]} ${m[2]}`).sort();
    expect(inFormula).toEqual(Object.values(pin.tarballs).map((t) => `${t.url} ${t.sha256}`).sort());
    // scripts/linux-suite.sh reads the pin rather than holding a copy.
    expect(read("scripts/linux-suite.sh")).not.toMatch(/[0-9a-f]{64}/);
    expect(read("scripts/linux-suite.sh")).toContain("scripts/zig-pin.json");
  });
  it("builds the obd-ble helper on macOS only, after the Zig builds and before the stage", () => {
    const at = formula.search(/^ {4}system "obd-ble\/build\.sh" if OS\.mac\? && File\.exist\?\("obd-ble\/build\.sh"\)$/m);
    expect(at, 'system "obd-ble/build.sh" if OS.mac? && File.exist?("obd-ble/build.sh")').toBeGreaterThan(formula.indexOf('cd("ediabasd")'));
    expect(at).toBeLessThan(formula.indexOf('system "bash", stage_script'));
    expect(formula.match(/system "obd-ble\/build\.sh"/g)).toHaveLength(1);
  });
  // The formula's url names the last release's archive until the next release, and an archive from
  // before the helper has no obd-ble/: the build is skipped there rather than failing every install.
  it("skips the helper's build when the archive has no obd-ble/build.sh", () => {
    const line = formula.split("\n").find((l) => l.includes('system "obd-ble/build.sh"')) ?? "";
    expect(line).toContain('File.exist?("obd-ble/build.sh")');
  });
  it("tests the installed helper's --version on macOS, when it is installed", () => {
    const test = formula.slice(formula.indexOf("  test do"));
    expect(test).toMatch(/^ {4}if OS\.mac\? && \(libexec\/"bimmer-bridge\/obd-ble"\)\.exist\?\n {6}assert_equal "obd-ble contract 1", shell_output\("#\{libexec\}\/bimmer-bridge\/obd-ble --version"\)\.strip\n {4}end$/m);
  });
  it("stages with the prefix written in and Homebrew's node by its path", () => {
    expect(formula).toMatch(/system "bash", stage_script, "--prefix", prefix, "--absolute",\s+"--node", Formula\["node"\]\.opt_bin\/"node"/);
  });
  // The formula's url names release v0.16.0's archive (mac-mcp/, dev/stage-install.sh), CI's copy an
  // archive of this commit (server/, scripts/stage-install.sh): it builds whichever layout it unpacks.
  it("builds the server and stages from the new layout, and from release v0.16.0's when that is what it unpacked", () => {
    expect(formula).toMatch(/^ {4}stage_script = File\.exist\?\("scripts\/stage-install\.sh"\) \? "scripts\/stage-install\.sh" : "dev\/stage-install\.sh"$/m);
    expect(formula).toMatch(/^ {4}server_dir = File\.directory\?\("server"\) \? "server" : "mac-mcp"$/m);
    expect(formula).toMatch(/^ {4}cd server_dir do$/m);
    // No other stage call or cd names one layout's path alone.
    expect(formula).not.toMatch(/system "bash", "[^"]*stage-install\.sh"/);
    expect(formula).not.toMatch(/\bcd\(?\s*"(?:server|mac-mcp)"/);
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
      expect(firstRun, name).toBe('scripts/check-release-tag.sh "$GITHUB_REF"');
    }
  });
  it("asks whether CI passed on the tag's commit before anything is made, in the first job, which alone may read the runs", () => {
    const first = job(jobNames[0] ?? "");
    expect(first).toMatch(/permissions:\n\s+contents: read\n\s+actions: read\n/);
    expect(yml.match(/actions: read/g)).toHaveLength(1);
    const lines = [...first.matchAll(/^ {8}run: (.*)$/gm)].map((m) => m[1]);
    expect(lines[1]).toBe('scripts/check-ci-passed.sh "$GITHUB_REF"');
    // Every other job waits for the first, so none builds or drafts without it.
    for (const name of jobNames.slice(1)) expect(job(name), name).toMatch(new RegExp(`^ {4}needs: \\[?${jobNames[0]}\\b`, "m"));
  });
  it("checks out the whole history in every job, which the tag check's look at origin/main needs", () => {
    for (const name of jobNames) {
      const body = job(name);
      const steps = body.slice(body.indexOf("steps:"));
      expect(steps.slice(0, steps.indexOf("run:")), name).toMatch(/- uses: actions\/checkout@v\d+\n\s+with:\n(?:\s+[a-z-]+: .*\n)*?\s+fetch-depth: 0\n/);
    }
  });
  it("creates a draft, never published and never over an existing release, with no secret but its own token", () => {
    expect(yml).toMatch(/gh release create [^\n]*--draft/);
    expect(yml).not.toMatch(/gh release (edit|upload|delete)|--draft=false|--latest|--clobber/);
    expect([...new Set([...yml.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]))]).toEqual(["GITHUB_TOKEN"]);
  });
  it("builds the aarch64 tarball on ubuntu-24.04-arm, and gets its Zig from scripts/fetch-zig.sh", () => {
    expect(yml).toContain("ubuntu-24.04-arm");
    expect(yml).toContain('scripts/fetch-zig.sh "$RUNNER_TEMP/zig" >> "$GITHUB_PATH"');
  });
  // CI's Release build takes its legs from the plan job (scripts/ci-plan.mjs); that the two Linux
  // legs, ubuntu-24.04-arm among them, are there on every event is tools/test/ci-plan.test.ts's.
  it("has its aarch64 tarball's build run on every change too: CI's Release build takes its legs from the plan job", () => {
    const ci = read(".github/workflows/ci.yml");
    const releaseJob = ci.slice(ci.indexOf("\n  release:\n"), ci.indexOf("\n  formula:\n"));
    expect(releaseJob).toMatch(/\n {4}needs: plan\n/);
    expect(releaseJob).toMatch(/\n {8}include: \$\{\{ fromJSON\(needs\.plan\.outputs\.release_legs\) \}\}\n/);
    expect(releaseJob).not.toContain("runner: ubuntu-24.04-arm");
    expect(releaseJob).toContain("scripts/make-tarball.sh --source");
  });
  it("makes every file it uploads with a script a pull request runs", () => {
    for (const s of ["scripts/make-source-archive.sh", "scripts/make-skill-files.sh", "scripts/make-tarball.sh", "scripts/write-sha256sums.sh", "scripts/fetch-zig.sh"]) {
      expect(yml, s).toContain(s);
      expect(read(".github/workflows/ci.yml"), s).toContain(s);
    }
  });
  it("runs one scripts/ script per step, but for the draft-release step, as its header says", () => {
    const steps = yml.split(/^ {6}- /m).slice(1);
    const withRun = steps.filter((s) => /^\s*run:|\n {8}run:/.test(s));
    expect(withRun.length).toBeGreaterThanOrEqual(10);
    const inline = withRun.filter((s) => {
      const r = /(?:^|\n {8})run: (.*)/.exec(s)?.[1] ?? "";
      // One call: no ; & or | (so no pipe, list or block), and no redirection but to $GITHUB_PATH.
      return !/^scripts\/[a-z0-9-]+\.sh [^;&|]*$/.test(r) || (r.includes(">") && !/^[^>]*>> "\$GITHUB_PATH"$/.test(r));
    });
    expect(inline.map((s) => /^name: (.*)/.exec(s)?.[1])).toEqual(["The draft release (fails, changing nothing, if a release of this tag exists)"]);
    // Each build job writes a .sha256 beside what it uploads; the last job checks them all first.
    expect(job("source")).toContain('scripts/write-sha256sums.sh --each "$RUNNER_TEMP/assets"');
    expect(job("linux")).toContain('scripts/write-sha256sums.sh --check-each "$RUNNER_TEMP/source"');
    expect(job("linux")).toContain('scripts/write-sha256sums.sh --each "$RUNNER_TEMP/tarball"');
    const last = job("release");
    expect(last.indexOf("scripts/check-release-assets.sh")).toBeGreaterThan(0);
    expect(last.indexOf("scripts/check-release-assets.sh")).toBeLessThan(last.indexOf('scripts/write-sha256sums.sh "$RUNNER_TEMP/assets"'));
    expect(last.indexOf('scripts/write-sha256sums.sh "$RUNNER_TEMP/assets"')).toBeLessThan(last.indexOf("gh release create"));
  });
});

describe(".github/workflows/ci.yml: when it runs", () => {
  it("on a push to main, a pull request, by hand and once a week", () => {
    const on = /^on:\n((?: .*\n)+)/m.exec(read(".github/workflows/ci.yml"))?.[1] ?? "";
    expect(on).toContain("  push:\n    branches: [main]\n");
    expect(on).toContain("  pull_request:\n");
    expect(on).toContain("  workflow_dispatch:\n");
    // One cron line: minute, hour, any day of the month, any month, one day of the week.
    expect(on.match(/- cron: /g)).toHaveLength(1);
    expect(on).toMatch(/ {2}schedule:\n(?: {4}#.*\n)* {4}- cron: "\d+ \d+ \* \* [0-6]"\n/);
  });
});

describe(".github/workflows/ci.yml: which run a later push cancels", () => {
  it("a pull request's only: a run on main has a group of its own, so it is neither cancelled nor dropped while it waits", () => {
    const block = /^concurrency:\n((?: .*\n)+)/m.exec(read(".github/workflows/ci.yml"))?.[1] ?? "";
    expect(block).toContain("  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n");
    expect(block).toContain("  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}\n");
  });
});

describe(".github/workflows/ci.yml: the obd-ble helper", () => {
  const ci = read(".github/workflows/ci.yml");
  const native = ci.slice(ci.indexOf("\n  native:\n"), ci.indexOf("\n  watch:\n"));
  const steps = native.slice(native.indexOf("\n    steps:\n")).split(/\n(?= {6}- )/).slice(1);
  it("is built and checked by obd-ble/test.sh in one step of the macOS native job's Zig leg, after Test, with no Bluetooth checks", () => {
    expect(native).toContain("runs-on: macos-latest");
    const at = steps.findIndex((s) => s.startsWith("      - name: obd-ble helper\n"));
    expect(at).toBeGreaterThan(steps.findIndex((s) => s.startsWith("      - name: Test\n")));
    expect(steps.findIndex((s) => s.startsWith("      - name: Test\n"))).toBeGreaterThan(0);
    const step = steps[at] ?? "";
    const cond = /\n {8}if: (.*)\n/.exec(step)?.[1] ?? "";
    expect(cond).toContain("!cancelled()");
    expect(cond).toContain("matrix.key == 'zig'");
    expect(step).toMatch(/\n {8}run: obd-ble\/test\.sh(\n|$)/);
    expect(ci.match(/obd-ble\/test\.sh/g)).toHaveLength(1);
    expect(ci).not.toContain("OBD_BLE_BT_TESTS");
  });
  it("is no leg of its own: the matrix has no key obd-ble, and the Zig leg's name says it holds the helper", () => {
    expect(native).not.toContain("key: obd-ble");
    expect(native).toMatch(/\n {10}- name: Zig \(kline, gate, ediabasd\), obd-ble helper\n {12}key: zig\n/);
  });
});

describe(".github/workflows/ci.yml: the plan job", () => {
  const ci = read(".github/workflows/ci.yml");
  /** A job's text, from its line to the next job's. */
  const job = (name: string) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    const next = ci.slice(start + 1).search(/\n {2}[\w-]+:\n/);
    return start < 0 ? "" : ci.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  const plan = job("plan");
  it("runs on ubuntu-latest and checks out the merge commit and its first parent", () => {
    expect(plan).toMatch(/\n {4}runs-on: ubuntu-latest\n/);
    expect(plan).toMatch(/- uses: actions\/checkout@v5\n {8}with:\n(?: {10}#.*\n)* {10}fetch-depth: 2\n/);
  });
  it("lists the changed paths of a pull request only, and puts the script's three lines in its outputs", () => {
    const listing = plan.indexOf("git diff --name-only --no-renames -z HEAD^1 HEAD");
    const ifPr = plan.indexOf('if [ "$GITHUB_EVENT_NAME" = pull_request ]; then\n');
    expect(ifPr).toBeGreaterThan(0);
    expect(listing).toBeGreaterThan(ifPr);
    expect(listing).toBeLessThan(plan.indexOf("\n          else\n", ifPr));
    expect(plan).toMatch(/node scripts\/ci-plan\.mjs "\$GITHUB_EVENT_NAME" [^\n]*\| tee -a "\$GITHUB_OUTPUT"\n/);
    expect(plan).toMatch(/\n {4}outputs:\n {6}macos: \$\{\{ steps\.plan\.outputs\.macos \}\}\n {6}parity: \$\{\{ steps\.plan\.outputs\.parity \}\}\n {6}release_legs: \$\{\{ steps\.plan\.outputs\.release_legs \}\}\n/);
    expect(plan).toMatch(/\n {8}id: plan\n/);
  });
  it("gates the macOS jobs: native, watch and formula need it and run when it says macos", () => {
    for (const name of ["native", "watch", "formula"]) {
      const text = job(name);
      expect(text, name).toMatch(/\n {4}needs: plan\n/);
      expect(text, name).toMatch(/\n {4}if: \$\{\{ needs\.plan\.outputs\.macos == 'true' \}\}\n/);
    }
  });
  it("gates the parity job by its own output, under the name a pull request shows", () => {
    expect(job("parity")).toMatch(/\n {4}name: Reference and parity harness\n {4}needs: plan\n {4}if: \$\{\{ needs\.plan\.outputs\.parity == 'true' \}\}\n/);
  });
  it("does not hold up the Linux suites: mcp and zig-linux neither need it nor wait on it", () => {
    for (const name of ["mcp", "zig-linux"]) {
      const text = job(name);
      expect(text, name).not.toBe("");
      expect(text, name).not.toMatch(/\n {4}needs:/);
      expect(text, name).not.toMatch(/\n {4}if:/);
    }
  });
  it("leaves four macOS jobs besides release, the five macOS runners a pull request takes at most with the native legs", () => {
    expect(ci.match(/runs-on: macos-latest/g)).toHaveLength(4);
    for (const name of ["native", "parity", "watch", "formula"]) expect(job(name), name).toContain("runs-on: macos-latest");
    expect(job("native").match(/\n {10}- name: /g)).toHaveLength(2);
  });
});

describe(".github/workflows/ci.yml: the reference and the parity harness", () => {
  const ci = read(".github/workflows/ci.yml");
  const start = ci.indexOf("\n  parity:\n");
  const job = start < 0 ? "" : ci.slice(start, ci.indexOf("\n  watch:\n"));
  const suites: [string, string][] = [
    ["reference/harness/coverage.Tests", "coverage"],
    ["reference/harness/census.Tests", "census"],
    ["reference/engine/EdiabasLib.Native.Tests", "native"],
    ["reference/engine/Core.Tests", "core"],
    ["reference/engine/ediabasd-net.Tests", "ediabasd-net"],
  ];
  it("is a job of its own, so that a pull request can leave it out, and the native matrix runs no .NET", () => {
    expect(job).toContain("uses: actions/setup-dotnet@v5\n");
    const native = ci.slice(ci.indexOf("\n  native:\n"), start);
    expect(native).not.toMatch(/dotnet|key: parity/);
  });
  it("runs in write mode from its first dotnet test", () => {
    const write = job.indexOf("export BIMMER_WRITE_FIXTURES=1\n");
    expect(write).toBeGreaterThan(0);
    expect(write).toBeLessThan(job.indexOf("dotnet test "));
  });
  it("runs each of the five suites once, in order, each held to its skip pin", () => {
    let at = 0;
    for (const [path, suite] of suites) {
      const run = `dotnet test ${path} 2>&1 | tee "$RUNNER_TEMP/${suite}.log"\n`;
      const check = `scripts/check-skips.sh ${suite} macos < "$RUNNER_TEMP/${suite}.log"\n`;
      expect(ci.split(`dotnet test ${path}`).length - 1, path).toBe(1);
      // The check on the line after the run.
      const r = job.indexOf(`${run}          ${check}`);
      expect(r, path).toBeGreaterThan(at);
      at = r + run.length;
    }
    const golden = job.indexOf("scripts/check-golden-rewrite.sh\n");
    const rest = job.indexOf("git diff --stat --exit-code --ignore-submodules=dirty HEAD -- . ':(exclude)policy'");
    expect(golden).toBeGreaterThan(at);
    expect(rest).toBeGreaterThan(golden);
  });
});

describe(".github/workflows/ci.yml: the Zig cache", () => {
  const ci = read(".github/workflows/ci.yml");
  /** A job's text, from its line to the next job's. */
  const job = (name: string) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    const next = ci.slice(start + 1).search(/\n {2}[\w-]+:\n/);
    return start < 0 ? "" : ci.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  /** A job's steps, each from its `- ` line to the next step's. */
  const steps = (text: string) => {
    const at = text.indexOf("\n    steps:\n");
    return at < 0 ? [] : text.slice(at + "\n    steps:\n".length).split(/\n(?= {6}- )/);
  };
  const jobs: [string, string, string][] = [
    // job, its key in the cache keys, the condition its Zig steps carry ("" for none)
    ["mcp", "mcp", ""],
    ["native", "${{ matrix.key }}", ""],
    ["parity", "parity", ""],
  ];
  it("is not restored or saved by setup-zig in any job", () => {
    const setups = ci.split(/\n(?= {6}- )/).filter((s) => s.includes("mlugg/setup-zig@"));
    expect(setups).toHaveLength(3);
    for (const s of setups) {
      expect(s).toMatch(/\n {8}with:\n(?: {10}.*\n?)*? {10}use-cache: false(\n|$)/);
      expect(s).not.toContain("cache-key:");
    }
    expect(ci.match(/uses: actions\/cache\/restore@v4\n {8}with:\n {10}path: \.zig-cache\n/g)).toHaveLength(3);
    expect(ci.match(/uses: actions\/cache\/save@v4\n {8}with:\n {10}path: \.zig-cache\n/g)).toHaveLength(3);
  });
  for (const [name, key, cond] of jobs) {
    const all = steps(job(name));
    const prefix = `zig-cache-\${{ runner.os }}-\${{ runner.arch }}-${key}-`;
    const runKey = `${prefix}\${{ github.run_id }}-\${{ github.run_attempt }}`;
    it(`${name}: restores the newest cache for its key directly after setup-zig`, () => {
      const setup = all.findIndex((s) => s.includes("mlugg/setup-zig@"));
      expect(setup).toBeGreaterThan(0);
      const restore = all[setup + 1] ?? "";
      expect(restore).toContain("uses: actions/cache/restore@v4\n");
      expect(restore).toContain("path: .zig-cache\n");
      expect(restore).toContain(`key: ${runKey}\n`);
      expect(restore).toMatch(new RegExp(`restore-keys: ${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\n|$)`));
      if (cond) expect(restore).toContain(cond);
      else expect(restore).not.toMatch(/\n {8}if:/);
    });
    it(`${name}: saves on main only, under its key, after clearing a cache over 2048 MiB`, () => {
      const save = all.findIndex((s) => s.includes("uses: actions/cache/save@v4"));
      expect(save).toBe(all.length - 1);
      const clear = all[save - 1] ?? "";
      for (const s of [all[save] ?? "", clear]) {
        expect(s).toMatch(/\n {8}if: \$\{\{.*!cancelled\(\).*\}\}\n/);
        expect(s).toContain("github.ref == 'refs/heads/main'");
        if (cond) expect(s).toContain(cond);
      }
      expect(all[save]).toContain("path: .zig-cache\n");
      expect(all[save]).toMatch(new RegExp(`key: ${runKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\n|$)`));
      const mkdir = clear.indexOf("mkdir -p .zig-cache");
      expect(mkdir).toBeGreaterThan(0);
      expect(clear.indexOf("du -sm .zig-cache")).toBeGreaterThan(mkdir);
      expect(clear).toContain("2048");
    });
  }
});

describe("NOTICE.md", () => {
  const notice = read("NOTICE.md");
  it("counts the runtime packages an install carries, by licence, as server/package-lock.json has them", () => {
    const lock = JSON.parse(read("server/package-lock.json")) as { packages: Record<string, { dev?: boolean; devOptional?: boolean; license?: string }> };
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
  /** What `git ls-files` is asked for: the workflows, and composite actions when .github/actions/ exists. */
  const LS = ["ls-files", ".github/workflows/", ".github/actions/"];
  /** The YAML files in a `git ls-files` listing. */
  const actionFiles = (listing: string) => listing.split("\n").filter((f) => /\.ya?ml$/.test(f));
  const workflows = actionFiles(run("git", LS, { cwd: root }).stdout);
  /** Every `uses:` value in a workflow's text, however spaced or quoted; a line with a `uses:` key
   *  outside a comment in a form this does not read (a flow mapping, say) fails the test. */
  const usesIn = (text: string) =>
    text.split("\n").flatMap((line) => {
      const code = line.replace(/(^|\s)#.*$/, "");
      if (!/(^|[\s{,-])["']?uses["']?[ \t]*:/.test(code)) return [];
      const m = /^[ \t]*(?:-[ \t]+)?(["']?)uses\1[ \t]*:[ \t]*(["']?)([^"'\s]+)\2[ \t]*$/.exec(code);
      expect(m, `a uses line this test cannot read: ${line}`).not.toBeNull();
      return [m?.[3] ?? ""];
    });
  const uses = (file: string) => usesIn(read(file));
  /** Each `uses:` outside actions/* that is not pinned to a full commit SHA, as `file: value`. */
  const unpinned = (files: string[], readFile: (file: string) => string) =>
    files.flatMap((file) =>
      usesIn(readFile(file))
        .filter((u) => !u.startsWith("actions/") && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u))
        .map((u) => `${file}: ${u}`),
    );
  it("reads uses: with any spacing, tabs, quotes and a comment after it", () => {
    const text = [
      "    - uses: a/b@v1",
      "      -  uses:  c/d@v2   # two spaces",
      "\t- uses:\te/f@v3",
      "      - 'uses': \"g/h@v4\"",
      '      - "uses": \'i/j@v5\' # quoted',
      "        uses: k/l@v6",
      "      # - uses: not/me@v0",
      "      - run: echo uses-nothing # not a uses: line",
    ].join("\n");
    expect(usesIn(text)).toEqual(["a/b@v1", "c/d@v2", "e/f@v3", "g/h@v4", "i/j@v5", "k/l@v6"]);
    expect(() => usesIn("      - { uses: x/y@v1 }")).toThrow(/cannot read/);
  });
  it("reads the workflows", () => {
    expect(workflows).toContain(".github/workflows/ci.yml");
    expect(workflows).toContain(".github/workflows/release.yml");
  });
  it("pins every action outside actions/* to a full commit SHA, never a tag", () => {
    expect(unpinned(workflows, read)).toEqual([]);
  });
  it("reads a composite action under .github/actions/ when that folder exists, and holds it to the same pin", () => {
    const repo: TempRepo = makeTempRepo("actions-");
    try {
      repo.put(".github/workflows/ci.yml", "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n");
      repo.put(".github/actions/setup/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: someone/x@v3\n");
      repo.git("add", ".github");
      const files = actionFiles(repo.git(...LS));
      expect(files).toContain(".github/actions/setup/action.yml");
      expect(unpinned(files, (f) => readFileSync(join(repo.dir, f), "utf8"))).toEqual([".github/actions/setup/action.yml: someone/x@v3"]);
      // With no .github/actions/ the listing is the workflows alone, and git does not fail on it.
      repo.git("rm", "-r", "-q", "-f", ".github/actions");
      expect(actionFiles(repo.git(...LS))).toEqual([".github/workflows/ci.yml"]);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });
  it("gives every setup-zig step the version of scripts/zig-pin.json", () => {
    const pin = (JSON.parse(read("scripts/zig-pin.json")) as { version: string }).version;
    const steps = workflows.flatMap((file) => {
      const text = read(file);
      const versions = [...text.matchAll(/uses: mlugg\/setup-zig@.*\n\s+with:\n\s+version: (\S+)\n/g)].map((m) => `${file}: ${m[1]}`);
      expect(versions.length, `${file}: a setup-zig step whose version this test cannot read`).toBe(uses(file).filter((u) => u.startsWith("mlugg/setup-zig@")).length);
      return versions.map((v) => [v, `${file}: ${pin}`]);
    });
    expect(steps.length).toBeGreaterThan(0);
    for (const [found, wanted] of steps) expect(found).toBe(wanted);
  });
  it("pins the first-party actions/* by major version, as before", () => {
    // A sub-action (actions/cache/restore) is pinned as its action is.
    for (const file of workflows) for (const u of uses(file).filter((u) => u.startsWith("actions/"))) expect(u, `${file}: ${u}`).toMatch(/^actions\/[\w.-]+(?:\/[\w.-]+)?@v\d+$/);
  });
  it("release.yml uses no action outside actions/* at all", () => {
    const all = uses(".github/workflows/release.yml");
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((u) => !u.startsWith("actions/"))).toEqual([]);
  });
});

describe("scripts/fetch-zig.sh, a copy beside a stand-in pin and tarball (file://)", () => {
  const platform = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "macos" : "linux"}`;
  /** The script copied to tmp/scripts/, so it reads tmp/scripts/zig-pin.json: a pin naming a tarball that
   *  holds zig-<platform>-9.9.9/zig, which reports `reports`, by `sha`. */
  function standIn(o: { reports?: string; sha?: string; tarballs?: object } = {}) {
    const src = join(tmp, "src");
    const stem = `zig-${platform}-9.9.9`;
    mkdirSync(join(src, stem), { recursive: true });
    writeFileSync(join(src, stem, "zig"), `#!/bin/sh\n[ "$1" = version ] && echo ${o.reports ?? "9.9.9"}\n`);
    chmodSync(join(src, stem, "zig"), 0o755);
    const tarball = join(tmp, `${stem}.tar.xz`);
    const t = run("tar", ["-cJf", tarball, "-C", src, stem]);
    expect(t.status, t.out).toBe(0);
    const tarballs = o.tarballs ?? { [platform]: { url: `file://${tarball}`, sha256: o.sha ?? sha256(readFileSync(tarball)) } };
    mkdirSync(join(tmp, "scripts"), { recursive: true });
    copyFileSync(join(root, "scripts/fetch-zig.sh"), join(tmp, "scripts/fetch-zig.sh"));
    writeFileSync(join(tmp, "scripts/zig-pin.json"), JSON.stringify({ version: "9.9.9", tarballs }));
    return join(tmp, "scripts/fetch-zig.sh");
  }
  const env = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" });
  it("unpacks the pinned tarball after its SHA-256 checks, and prints the folder of zig", () => {
    const r = run("bash", [standIn(), join(tmp, "zig")], { env: env() });
    expect(r.status, r.out).toBe(0);
    const dir = join(tmp, "zig", `zig-${platform}-9.9.9`);
    expect(r.stdout).toBe(`${dir}\n`);
    expect(existsSync(join(dir, "zig"))).toBe(true);
    expect(existsSync(join(tmp, "zig", `zig-${platform}-9.9.9.tar.xz`))).toBe(false);
  });
  it("reads only the pin beside it: no environment variable names another", () => {
    const script = standIn();
    writeFileSync(join(tmp, "other-pin.json"), JSON.stringify({ version: "9.9.9", tarballs: {} }));
    const r = run("bash", [script, join(tmp, "zig")], { env: { ...env(), ZIG_PIN_JSON: join(tmp, "other-pin.json") } });
    expect(r.status, r.out).toBe(0);
    expect(read("scripts/fetch-zig.sh")).not.toMatch(/ZIG_PIN|\$\{?[A-Z_]*PIN/);
    for (const f of run("git", ["ls-files", ".github/workflows/"], { cwd: root }).stdout.split("\n").filter(Boolean))
      expect(read(f), f).not.toContain("ZIG_PIN");
  });
  it("fails on a SHA-256 that is not the pin's, unpacking nothing", () => {
    const r = run("bash", [standIn({ sha: "0".repeat(64) }), join(tmp, "zig")], { env: env() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nothing was unpacked");
    expect(existsSync(join(tmp, "zig", `zig-${platform}-9.9.9`))).toBe(false);
    expect(r.stdout).toBe("");
  });
  it("fails when the zig it unpacked reports another version", () => {
    const r = run("bash", [standIn({ reports: "9.9.8" }), join(tmp, "zig")], { env: env() });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("reports 9.9.8, not 9.9.9");
  });
  it("fails on a pin with nothing for this platform, and is a usage error without a folder", () => {
    const script = standIn({ tarballs: {} });
    expect(run("bash", [script, join(tmp, "zig")], { env: env() }).status).toBe(1);
    expect(run("bash", [script], { env: env() }).status).toBe(2);
  });
});
